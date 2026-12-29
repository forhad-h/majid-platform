import { useEffect, useState } from "react";
import { auth } from "./auth.ts";

/** The provider sends the browser back here with a code; exchange it and go back to the map. */
export function AuthCallback() {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!auth) return setError("sign-in is not configured on this map");
    auth.completeSignIn().then(
      (returnTo) => window.location.replace(returnTo),
      (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    );
  }, []);
  if (!error) return <div className="loading">Signing you in…</div>;
  return (
    <div className="loading" role="alert">
      <p>Sign-in failed: {error}</p>
      <a href="/">Back to the map</a>
    </div>
  );
}
