import shared from "paseo-plugin-core/config/vitest.json" with { type: "json" };
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: shared,
});
