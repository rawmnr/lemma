import { useEffect, useState } from "react";

export interface Route {
  /** Decoded path segments, e.g. ['runs', 'abc-123']. */
  segments: string[];
}

function parseHash(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const clean = raw.split("?")[0] ?? "";
  const segments = clean
    .split("/")
    .filter(Boolean)
    .map((s) => decodeURIComponent(s));
  return { segments };
}

export function useRoute(): Route {
  const [segments, setSegments] = useState<Route["segments"]>(
    () => parseHash(window.location.hash).segments,
  );
  useEffect(() => {
    const onChange = () =>
      setSegments(parseHash(window.location.hash).segments);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return { segments };
}

export function navigate(path: string): void {
  if (window.location.hash === `#${path}`) return;
  window.location.hash = path;
}
