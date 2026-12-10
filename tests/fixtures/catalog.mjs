import { readFile } from "node:fs/promises";

const catalogue = new URL("./catalog.sql", import.meta.url);

// Call only with an isolated test database owner; app code never imports this.
export async function loadTestCatalog(db) {
  const sql = await readFile(catalogue, "utf8");
  if (typeof db.exec === "function") await db.exec(sql);
  else await db.query(sql);
}
