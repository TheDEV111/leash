import { defineConfig } from "vitest/config";

// The devnet integration tests share one Yaci faucet and one chain. Run test
// files one at a time so two scenarios never race for the same faucet UTxO.
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
