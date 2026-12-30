# The archive of older fixes (ADR 0008, update of 2026-12-30): ClickHouse writes one
# Parquet file per day and source here, signing with its instance role, so no keys
# exist. Private, encrypted, versioned (an overwrite after late fixes keeps the old
# file a while), moved to cheaper storage as it ages. Written and validated, not applied.

resource "aws_s3_bucket" "archive" {
  bucket_prefix = "${local.name}-archive-"
}

resource "aws_s3_bucket_public_access_block" "archive" {
  bucket                  = aws_s3_bucket.archive.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "archive" {
  bucket = aws_s3_bucket.archive.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "archive" {
  bucket = aws_s3_bucket.archive.id

  rule {
    id     = "age-out"
    status = "Enabled"
    filter {
      prefix = "telemetry/"
    }
    transition {
      days          = var.archive_infrequent_after_days
      storage_class = "STANDARD_IA"
    }
    transition {
      days          = var.archive_glacier_after_days
      storage_class = "GLACIER_IR"
    }
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

# Only the ClickHouse instance writes and reads the archive (through the stores' role).
data "aws_iam_policy_document" "archive" {
  statement {
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.archive.arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
    resources = ["${aws_s3_bucket.archive.arn}/*"]
  }
}

resource "aws_iam_role_policy" "store_archive" {
  name   = "write-archive"
  role   = aws_iam_role.store.id
  policy = data.aws_iam_policy_document.archive.json
}
