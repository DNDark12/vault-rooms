import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/** These run two clients or the whole plugin with real timers, and take nearly all of the time. */
const isSlow = (file: string) => /\/obsidian-plugin\/test\/(crdt-|plugin\/)/.test(file.replaceAll("\\", "/"));

/** Deals the slow files out evenly. The default picks files by a hash of their name, which put most of them in one shard. */
class BalancedShards extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    return [...files]
      .sort((a, b) => Number(isSlow(b.moduleId)) - Number(isSlow(a.moduleId)) || (a.moduleId < b.moduleId ? -1 : 1))
      .filter((_, position) => position % count === index - 1);
  }
}

export default defineConfig({
  resolve: {
    alias: {
      obsidian: fileURLToPath(new URL("./apps/obsidian-plugin/test/obsidianMock.ts", import.meta.url))
    }
  },
  test: {
    include: ["packages/**/*.test.ts", "apps/**/*.test.ts"],
    environment: "node",
    pool: "threads",
    sequence: { sequencer: BalancedShards }
  }
});
