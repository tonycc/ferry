import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TemplateLibrary } from "./templates";

describe("TemplateLibrary.retiredDockerfiles", () => {
  it("只读文件,目录里混进子目录也不出错;没有这个目录时返回空", async () => {
    const root = await mkdtemp(join(tmpdir(), "ferry-templates-"));
    await mkdir(join(root, "demo", ".retired-dockerfiles", "stray"), { recursive: true });
    await writeFile(join(root, "demo", ".retired-dockerfiles", "2-b"), "FROM b\n");
    await writeFile(join(root, "demo", ".retired-dockerfiles", "1-a"), "FROM a\n");
    await mkdir(join(root, "bare"));
    const library = new TemplateLibrary(root);

    expect(await library.retiredDockerfiles("demo")).toEqual(["FROM a\n", "FROM b\n"]);
    expect(await library.retiredDockerfiles("bare")).toEqual([]);
    expect(await library.retiredDockerfiles("missing")).toEqual([]);
  });
});
