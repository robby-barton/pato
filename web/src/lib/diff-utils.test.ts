import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "./diff-utils.ts";

const MULTI_FILE_PATCH = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,2 +1,3 @@
 const kept = 1;
-const removed = 2;
+const added = 3;
+const extra = 4;
diff --git a/docs/notes.md b/docs/notes.md
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/docs/notes.md
@@ -0,0 +1 @@
+hello
diff --git a/old-name.txt b/new-name.txt
similarity index 100%
rename from old-name.txt
rename to new-name.txt
`;

describe("parseUnifiedDiff", () => {
  test("returns every file of a multi-file patch in order", () => {
    const result = parseUnifiedDiff(MULTI_FILE_PATCH);

    expect(result.status).toBe("ok");
    expect(
      result.files.map(({ name, prevName, type, hunks }) => ({
        name,
        prevName,
        type,
        additions: hunks.reduce((sum, hunk) => sum + hunk.additionLines, 0),
        deletions: hunks.reduce((sum, hunk) => sum + hunk.deletionLines, 0),
      })),
    ).toEqual([
      { name: "src/app.ts", prevName: undefined, type: "change", additions: 2, deletions: 1 },
      { name: "docs/notes.md", prevName: undefined, type: "new", additions: 1, deletions: 0 },
      {
        name: "new-name.txt",
        prevName: "old-name.txt",
        type: "rename-pure",
        additions: 0,
        deletions: 0,
      },
    ]);
  });

  test("reports empty and whitespace-only strings as empty", () => {
    for (const diff of ["", "  \n\t\n"]) {
      expect(parseUnifiedDiff(diff)).toEqual({ status: "empty", files: [] });
    }
  });

  test("falls back to the raw text for malformed patches", () => {
    for (const rawDiff of [
      // No file headers, so the parser yields no files.
      "this is not a patch\n",
      // The hunk ends before its declared line counts, so the parser throws.
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,5 +1,5 @@\n one\n",
    ]) {
      expect(parseUnifiedDiff(rawDiff)).toEqual({ status: "fallback", files: [], rawDiff });
    }
  });
});
