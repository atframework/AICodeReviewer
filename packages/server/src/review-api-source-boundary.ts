type SourceProfile = {
  readonly kind: string;
  readonly repository_url?: string | undefined;
  readonly port?: string | undefined;
  readonly depot_path?: string | undefined;
  readonly streams?: readonly string[] | undefined;
};

function withinPath(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}

function depotPath(value: string): string | undefined {
  const path = value.replace(/\/\.\.\.$/u, "");
  if (!path.startsWith("//") || /[\\#@*\p{Cc}]|\.\.\./u.test(path)) return undefined;
  const parts = path.slice(2).split("/");
  return parts.every(part => part !== "" && part !== "." && part !== "..") ? path : undefined;
}

function svnScope(input: string): { readonly authority: string; readonly path: string } | undefined {
  const absolute = /^(https?|svn(?:\+ssh)?|file):\/\/([^/?#]*)([^?#]*)$/iu.exec(input);
  if (!absolute || /[\\\p{Cc}]/u.test(input)) return undefined;
  if (absolute[1]!.toLowerCase() !== "file" && absolute[2] === "") return undefined;
  const path = absolute[3] ?? "";
  if (/(?:^|\/)\.{1,2}(?:\/|$)|\/{2}|%(?:2e|2f|5c|25)/iu.test(path)) return undefined;
  let url: URL;
  try { url = new URL(input); } catch { return undefined; }
  if (url.username || url.password || url.search || url.hash) return undefined;
  return { authority: `${url.protocol}//${url.host.toLowerCase()}`, path: url.pathname.replace(/\/+$/u, "") };
}

export function reviewSourceIsWithinProfile(profile: SourceProfile, repoRef: string): boolean {
  if (profile.kind === "svn") {
    const root = profile.repository_url ? svnScope(profile.repository_url) : undefined;
    const candidate = svnScope(repoRef);
    const configured = profile.repository_url?.replace(/\/+$/u, "");
    return !!configured && !!root && !!candidate && root.authority === candidate.authority &&
      withinPath(configured, repoRef.replace(/\/+$/u, "")) && withinPath(root.path, candidate.path);
  }
  if (profile.kind === "p4") {
    const candidate = depotPath(repoRef);
    if (!profile.port || !candidate) return false;
    const anchors = [...(profile.depot_path ? [profile.depot_path] : []), ...(profile.streams ?? [])];
    return anchors.some(value => {
      const root = depotPath(value);
      return root !== undefined && withinPath(root, candidate);
    });
  }
  const segments = repoRef.split("/");
  return segments.length >= 2 && segments.every(segment => segment !== "." && segment !== ".." && /^[a-zA-Z0-9_.-]+$/u.test(segment));
}
