import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("../supabase/migrations/20261219143000_bhrt_presale_atomic_workflows.sql", import.meta.url), "utf8");
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const script = await readFile(new URL("../script.js", import.meta.url), "utf8");

test("BSC checkout quotes preserve exact BHRT decimals and show the bonus breakdown", () => {
  assert.match(migration, /'bhrt_quantity', v_order\.total_bhrt::text/);
  assert.match(migration, /'base_bhrt_quantity', v_order\.bhrt_quantity::text/);
  assert.match(migration, /'bonus_bhrt', v_order\.bonus_bhrt::text/);
  assert.match(migration, /'bonus_percent', v_order\.bonus_percent/);
  assert.match(html, /id="quoteBaseQuantity"/);
  assert.match(html, /id="quoteBonus"/);
  assert.match(html, /id="quoteQuantity"/);
  assert.match(script, /parseBhrtUnits\(data\.quote\.bhrt_quantity\) !== expectedPricing\.totalUnits/);
  assert.match(script, /parseBhrtUnits\(data\.quote\.bonus_bhrt\) !== expectedPricing\.bonusUnits/);
});
