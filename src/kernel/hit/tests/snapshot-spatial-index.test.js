// SPDX-License-Identifier: MIT

import { SnapshotSpatialIndex } from "../snapshot-spatial-index.js";
import { RectangleRange } from "../../range/index.js";

describe("SnapshotSpatialIndex", () => {
  test("按区块网格查询相交对象，替换与删除不影响其他对象", () => {
    const index = new SnapshotSpatialIndex({ cellSize: 100 });
    index.replace("a", 1, new RectangleRange(10, 10, 20, 20));
    index.replace("b", 1, new RectangleRange(80, 80, 20, 20));
    index.replace("far", 2, new RectangleRange(10, 10, 20, 20));

    expect([...index.query(1, new RectangleRange(0, 0, 30, 30))].sort()).toEqual(["a"]);
    expect([...index.query(1, new RectangleRange(70, 70, 40, 40))].sort()).toEqual(["b"]);
    expect([...index.query(2, new RectangleRange(0, 0, 30, 30))].sort()).toEqual(["far"]);

    index.replace("a", 1, new RectangleRange(200, 200, 20, 20));
    expect([...index.query(1, new RectangleRange(0, 0, 30, 30))]).toEqual([]);
    expect([...index.query(1, new RectangleRange(190, 190, 40, 40))]).toEqual(["a"]);
    index.delete("a");
    expect([...index.query(1, new RectangleRange(190, 190, 40, 40))]).toEqual([]);
  });

  test("跨越多个网格与零高度几何均可查询", () => {
    const index = new SnapshotSpatialIndex({ cellSize: 100 });
    index.replace("line", 1, new RectangleRange(50, 100, 150, 0));
    expect([...index.query(1, new RectangleRange(90, 90, 120, 20))]).toEqual(["line"]);
    expect([...index.query(1, new RectangleRange(90, 90, 10, 10))]).toEqual(["line"]);
  });
});
