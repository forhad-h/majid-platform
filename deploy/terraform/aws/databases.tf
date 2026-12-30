# TimescaleDB and ClickHouse on EC2 in the private subnets (2026-12-30). RDS has no
# TimescaleDB, and Timescale Cloud or ClickHouse Cloud need accounts of their own.
# TimescaleDB is a primary and a hot standby fed by streaming replication;
# ClickHouse is two replicas behind an internal load balancer, coordinated by
# ClickHouse Keeper on three nodes (embedded in both replicas, plus a small third).
# Each store node keeps its data on a separate encrypted EBS volume that outlives
# the instance, snapshotted daily. Both take TLS only, with
# certificates from a private CA made here for their names in a private DNS zone
# (services trust it through NODE_EXTRA_CA_CERTS). Passwords and server keys are
# made here and kept in Secrets Manager; the instances read them at first boot
# through their role. Keep the Terraform state encrypted (the S3 backend).
# See docs/adr/0014 (update of 2026-12-30). Written and validated, never applied.

data "aws_ssm_parameter" "ubuntu" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

resource "aws_security_group" "stores" {
  name        = "${local.name}-stores"
  description = "TimescaleDB and ClickHouse, reachable from the cluster nodes only"
  vpc_id      = aws_vpc.this.id

  ingress {
    description     = "PostgreSQL (TimescaleDB), TLS required"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_eks_cluster.this.vpc_config[0].cluster_security_group_id]
  }
  ingress {
    description     = "ClickHouse over HTTPS, through its load balancer"
    from_port       = 8443
    to_port         = 8443
    protocol        = "tcp"
    security_groups = [aws_security_group.clickhouse_lb.id]
  }
  ingress {
    description = "Between the store nodes: replication (5432), ClickHouse interserver HTTPS (9010), Keeper over TLS (9281, 9234)"
    from_port   = 0
    to_port     = 65535
    protocol    = "tcp"
    self        = true
  }
  egress {
    description = "Package mirrors and AWS APIs, through the NAT gateway"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "clickhouse_lb" {
  name        = "${local.name}-clickhouse-lb"
  description = "The ClickHouse load balancer, reachable from the cluster nodes only"
  vpc_id      = aws_vpc.this.id

  ingress {
    description     = "ClickHouse over HTTPS"
    from_port       = 8443
    to_port         = 8443
    protocol        = "tcp"
    security_groups = [aws_eks_cluster.this.vpc_config[0].cluster_security_group_id]
  }
  egress {
    description = "To the ClickHouse replicas"
    from_port   = 8443
    to_port     = 8443
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }
}

# Passwords: letters and digits only, so they need no escaping in a URL or a config.
resource "random_password" "timescale" {
  length  = 32
  special = false
}

resource "random_password" "clickhouse" {
  length  = 32
  special = false
}

resource "random_password" "replication" {
  length  = 32
  special = false
}

resource "random_password" "interserver" {
  length  = 32
  special = false
}

resource "aws_secretsmanager_secret" "stores" {
  name                    = "${local.name}/stores"
  description             = "TimescaleDB and ClickHouse passwords for the majid user"
  recovery_window_in_days = 7
}

resource "aws_secretsmanager_secret_version" "stores" {
  secret_id = aws_secretsmanager_secret.stores.id
  # Each node reads its own certificate and key (cert_<node>, key_<node>).
  secret_string = jsonencode(merge(
    {
      timescale_password   = random_password.timescale.result
      clickhouse_password  = random_password.clickhouse.result
      replication_password = random_password.replication.result
      interserver_password = random_password.interserver.result
      ca_cert              = tls_self_signed_cert.store_ca.cert_pem
    },
    { for k, _ in local.stores : "cert_${replace(k, "-", "_")}" => tls_locally_signed_cert.store[k].cert_pem },
    { for k, _ in local.stores : "key_${replace(k, "-", "_")}" => tls_private_key.store[k].private_key_pem },
  ))
}

# Private names for the stores, inside the VPC only.
resource "aws_route53_zone" "internal" {
  name    = "${local.name}.internal"
  comment = "Ibn Majid stores, private to the VPC"
  vpc {
    vpc_id = aws_vpc.this.id
  }
}

resource "aws_route53_record" "store" {
  for_each = local.stores

  zone_id = aws_route53_zone.internal.zone_id
  name    = local.store_hosts[each.key]
  type    = "A"
  ttl     = 60
  records = [aws_instance.store[each.key].private_ip]
}

# A private CA for the stores' server certificates.
resource "tls_private_key" "store_ca" {
  algorithm   = "ECDSA"
  ecdsa_curve = "P256"
}

resource "tls_self_signed_cert" "store_ca" {
  private_key_pem       = tls_private_key.store_ca.private_key_pem
  is_ca_certificate     = true
  validity_period_hours = 24 * 365 * 5
  allowed_uses          = ["cert_signing", "crl_signing"]
  subject {
    common_name  = "${local.name} stores CA"
    organization = "Ibn Majid"
  }
}

resource "tls_private_key" "store" {
  for_each = local.stores

  algorithm   = "ECDSA"
  ecdsa_curve = "P256"
}

resource "tls_cert_request" "store" {
  for_each = local.stores

  private_key_pem = tls_private_key.store[each.key].private_key_pem
  # ClickHouse replicas also answer for the load balancer's name.
  dns_names = concat([local.store_hosts[each.key]], startswith(each.key, "clickhouse-") ? [local.clickhouse_host] : [])
  subject {
    common_name = local.store_hosts[each.key]
  }
}

# Renew before it runs out: a new certificate goes into the secret, then onto the
# instance (the boot script's certificate step, run again by hand or over SSM).
resource "tls_locally_signed_cert" "store" {
  for_each = local.stores

  cert_request_pem      = tls_cert_request.store[each.key].cert_request_pem
  ca_private_key_pem    = tls_private_key.store_ca.private_key_pem
  ca_cert_pem           = tls_self_signed_cert.store_ca.cert_pem
  validity_period_hours = 24 * 365 * 2
  early_renewal_hours   = 24 * 30
  # Client auth too: the store nodes connect to each other (replication, Keeper).
  allowed_uses = ["digital_signature", "key_encipherment", "server_auth", "client_auth"]
}

# Each instance may read the store secret and nothing else; SSM gives a shell
# without SSH keys or open ports.
data "aws_iam_policy_document" "store_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "store_secret" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.stores.arn]
  }
}

resource "aws_iam_role" "store" {
  name               = "${local.name}-store"
  assume_role_policy = data.aws_iam_policy_document.store_assume.json
}

resource "aws_iam_role_policy" "store_secret" {
  name   = "read-store-secret"
  role   = aws_iam_role.store.id
  policy = data.aws_iam_policy_document.store_secret.json
}

resource "aws_iam_role_policy_attachment" "store_ssm" {
  role       = aws_iam_role.store.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "store" {
  name = "${local.name}-store"
  role = aws_iam_role.store.name
}

locals {
  # Every store node: its size, subnet (one zone each where it matters) and data volume (0: none).
  stores = {
    timescale           = { instance_type = var.timescale_instance_type, volume_gb = var.timescale_volume_gb, subnet = 0 }
    "timescale-replica" = { instance_type = var.timescale_instance_type, volume_gb = var.timescale_volume_gb, subnet = 1 }
    "clickhouse-1"      = { instance_type = var.clickhouse_instance_type, volume_gb = var.clickhouse_volume_gb, subnet = 0 }
    "clickhouse-2"      = { instance_type = var.clickhouse_instance_type, volume_gb = var.clickhouse_volume_gb, subnet = 1 }
    "keeper-3"          = { instance_type = var.keeper_instance_type, volume_gb = 0, subnet = 2 }
  }
  volumes         = { for k, v in local.stores : k => v if v.volume_gb > 0 }
  store_hosts     = { for k, _ in local.stores : k => "${k}.${local.name}.internal" }
  clickhouse_host = "clickhouse.${local.name}.internal"
  # Keeper's three voters: both ClickHouse replicas and keeper-3, by Keeper server id.
  keepers = [local.store_hosts["clickhouse-1"], local.store_hosts["clickhouse-2"], local.store_hosts["keeper-3"]]
  common = {
    secret_arn = aws_secretsmanager_secret.stores.arn
    region     = var.region
  }
  store_user_data = {
    timescale = templatefile("${path.module}/cloud-init/timescaledb.sh.tftpl", merge(local.common, {
      volume_id = aws_ebs_volume.store["timescale"].id, pg_major = var.timescale_postgres_major, vpc_cidr = var.vpc_cidr,
      node      = "timescale", role = "primary", primary_host = local.store_hosts["timescale"],
    }))
    "timescale-replica" = templatefile("${path.module}/cloud-init/timescaledb.sh.tftpl", merge(local.common, {
      volume_id = aws_ebs_volume.store["timescale-replica"].id, pg_major = var.timescale_postgres_major, vpc_cidr = var.vpc_cidr,
      node      = "timescale_replica", role = "replica", primary_host = local.store_hosts["timescale"],
    }))
    "clickhouse-1" = templatefile("${path.module}/cloud-init/clickhouse.sh.tftpl", merge(local.common, {
      volume_id = aws_ebs_volume.store["clickhouse-1"].id, version = var.clickhouse_version,
      node      = "clickhouse_1", host = local.store_hosts["clickhouse-1"], replica = "clickhouse-1", server_id = 1, keepers = local.keepers,
    }))
    "clickhouse-2" = templatefile("${path.module}/cloud-init/clickhouse.sh.tftpl", merge(local.common, {
      volume_id = aws_ebs_volume.store["clickhouse-2"].id, version = var.clickhouse_version,
      node      = "clickhouse_2", host = local.store_hosts["clickhouse-2"], replica = "clickhouse-2", server_id = 2, keepers = local.keepers,
    }))
    "keeper-3" = templatefile("${path.module}/cloud-init/keeper.sh.tftpl", merge(local.common, {
      version = var.clickhouse_version, node = "keeper_3", server_id = 3, keepers = local.keepers,
    }))
  }
}

resource "aws_instance" "store" {
  for_each = local.stores

  ami                    = data.aws_ssm_parameter.ubuntu.value
  instance_type          = each.value.instance_type
  subnet_id              = aws_subnet.private[each.value.subnet].id
  vpc_security_group_ids = [aws_security_group.stores.id]
  iam_instance_profile   = aws_iam_instance_profile.store.name
  user_data              = local.store_user_data[each.key]
  # Each instance needs the secret's current version when it first boots.
  depends_on = [aws_secretsmanager_secret_version.stores]

  metadata_options {
    http_tokens = "required"
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 30
    encrypted   = true
  }

  tags = { Name = "${local.name}-${each.key}" }

  # A new image or boot script must not replace a store by surprise: change them by hand.
  lifecycle {
    ignore_changes = [ami, user_data]
  }
}

resource "aws_ebs_volume" "store" {
  for_each = local.volumes

  availability_zone = local.azs[each.value.subnet]
  size              = each.value.volume_gb
  type              = "gp3"
  encrypted         = true
  tags              = { Name = "${local.name}-${each.key}-data", Backup = "${local.name}-stores" }

  # The data outlives the instance; delete it on purpose, not with a plan.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_volume_attachment" "store" {
  for_each = local.volumes

  device_name = "/dev/sdf"
  volume_id   = aws_ebs_volume.store[each.key].id
  instance_id = aws_instance.store[each.key].id
}

# The ClickHouse replicas behind one name (clickhouse.<env>.internal): a replica that
# stops answering /ping leaves the pool, and requests go to the other.
resource "aws_lb" "clickhouse" {
  name               = "${local.name}-clickhouse"
  internal           = true
  load_balancer_type = "network"
  subnets            = aws_subnet.private[*].id
  security_groups    = [aws_security_group.clickhouse_lb.id]
}

resource "aws_lb_target_group" "clickhouse" {
  name        = "${local.name}-clickhouse"
  port        = 8443
  protocol    = "TCP"
  vpc_id      = aws_vpc.this.id
  target_type = "instance"

  health_check {
    protocol            = "HTTPS"
    path                = "/ping"
    port                = "traffic-port"
    healthy_threshold   = 2
    unhealthy_threshold = 2
    interval            = 10
  }
}

resource "aws_lb_target_group_attachment" "clickhouse" {
  for_each = toset(["clickhouse-1", "clickhouse-2"])

  target_group_arn = aws_lb_target_group.clickhouse.arn
  target_id        = aws_instance.store[each.key].id
  port             = 8443
}

resource "aws_lb_listener" "clickhouse" {
  load_balancer_arn = aws_lb.clickhouse.arn
  port              = 8443
  protocol          = "TCP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.clickhouse.arn
  }
}

resource "aws_route53_record" "clickhouse" {
  zone_id = aws_route53_zone.internal.zone_id
  name    = local.clickhouse_host
  type    = "A"
  alias {
    name                   = aws_lb.clickhouse.dns_name
    zone_id                = aws_lb.clickhouse.zone_id
    evaluate_target_health = true
  }
}

# Daily snapshots of the data volumes, kept for a week.
data "aws_iam_policy_document" "dlm_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["dlm.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "dlm" {
  name               = "${local.name}-dlm"
  assume_role_policy = data.aws_iam_policy_document.dlm_assume.json
}

resource "aws_iam_role_policy_attachment" "dlm" {
  role       = aws_iam_role.dlm.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole"
}

resource "aws_dlm_lifecycle_policy" "stores" {
  description        = "Daily snapshots of the TimescaleDB and ClickHouse volumes"
  execution_role_arn = aws_iam_role.dlm.arn
  state              = "ENABLED"

  policy_details {
    resource_types = ["VOLUME"]
    target_tags    = { Backup = "${local.name}-stores" }

    schedule {
      name      = "daily"
      copy_tags = true
      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = ["02:00"]
      }
      retain_rule {
        count = var.store_snapshot_days
      }
    }
  }
}
