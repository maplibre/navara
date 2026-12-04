import { describe, expect, it } from "vitest";

import { propertyClass, propertyColumns } from "./properties";

describe("propertyColumns", () => {
  const trees = [
    { properties: { height: 12, 樹種: "クスノキ", "dbh-cm": 40 } },
    { properties: { height: 8.5, 樹種: "ケヤキ" } },
  ];

  it("types columns and renames keys that are not valid ids", () => {
    expect(propertyColumns(trees)).toEqual([
      { id: "height", source: "height", type: "number", hasMissing: false },
      { id: "__", source: "樹種", type: "string", hasMissing: false },
      { id: "dbh_cm", source: "dbh-cm", type: "number", hasMissing: true },
    ]);
  });

  it("takes ids mapped to keys, and declares no data for missing values", () => {
    const columns = propertyColumns(trees, { species: "樹種", dbh: "dbh-cm" });
    expect(propertyClass(columns)).toEqual({
      properties: {
        species: { name: "樹種", type: "STRING" },
        dbh: {
          name: "dbh-cm",
          type: "SCALAR",
          componentType: "FLOAT64",
          noData: -Number.MAX_VALUE,
        },
      },
    });
  });
});
