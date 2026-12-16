import type { ParsedDiffFile } from "@aicr/vcs";

// Routing hints only. File type or a matching API alone is never a verdict.
const nativeStorage = /\b(?:malloc|calloc|realloc|free|aligned_alloc|memcpy|memmove|memset|strcpy|strncpy|strcat|strncat|sprintf|snprintf)\s*\(|\b(?:new|nullptr|reinterpret_cast)\b|\bdelete\b(?!\s*;)/u;
const nativeBorrow = /\b(?:unique_ptr|shared_ptr|weak_ptr|make_unique|make_shared|span|basic_string_view)\s*<|\b(?:string_view|wstring_view)\b|(?:\.|->)\s*(?:data|c_str|release|reset|resize|reserve|erase|push_back|emplace_back)\s*\(/u;
const nativeAccess = /->\s*\w|[\w)\]]\s*\[\s*[\w(*]|\b(?:void|char|short|int|long|float|double|auto|u?int\d+_t)\s*\*|(?:^|\breturn\b|[=(,])\s*\*\s*[\w(]/u;
const rust = /\bunsafe\s*(?:\{|fn\b|impl\b|extern\b|trait\b)|\b(?:from_raw_parts(?:_mut)?|from_raw|into_raw|as_mut_ptr|as_ptr|set_len|get_unchecked(?:_mut)?|assume_init|transmute|MaybeUninit|ManuallyDrop)\b|\*\s*(?:const|mut)\b/u;
const go = /\bunsafe\s*\.\s*(?:Pointer|Add|Slice|SliceData|String|StringData)\b/u;

function matcher(path: string | undefined) {
  if (path && /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inl|ipp|tpp|cu|cuh|m|mm)$/iu.test(path)) {
    return (code: string) => nativeStorage.test(code) || nativeBorrow.test(code) || nativeAccess.test(code);
  }
  if (path?.endsWith(".rs")) return (code: string) => rust.test(code);
  if (path?.endsWith(".go")) return (code: string) => go.test(code);
  return undefined;
}

/** Track comments separately on each side. Context can delimit a comment but cannot trigger a check. */
export function touchesMemorySafety(file: ParsedDiffFile): boolean {
  for (const side of ["add", "delete"] as const) {
    const matches = matcher(side === "add" ? file.newPath : file.oldPath);
    if (!matches) continue;
    for (const hunk of file.hunks) {
      let inComment = false;
      for (const line of hunk.lines) {
        if (line.kind !== side && line.kind !== "context") continue;
        let text = line.content;
        if (inComment) {
          const end = text.indexOf("*/");
          if (end < 0) continue;
          text = text.slice(end + 2);
          inComment = false;
        }
        const code = text.replace(/"(?:\\.|[^"\\])*"|`[^`]*`|\/\/.*|\/\*.*?(?:\*\/|$)/gu, token => {
          if (token.startsWith("/*") && !token.endsWith("*/")) inComment = true;
          return " ";
        });
        if (line.kind === side && matches(code)) return true;
      }
    }
  }
  return false;
}
