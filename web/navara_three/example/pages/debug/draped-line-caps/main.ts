// ?case=row-edge: lines ending near a WebMercator row edge on Geographic
// terrain; otherwise the rows across the edge at longitude 0.
if (new URLSearchParams(location.search).get("case") === "row-edge") {
  await import("./rowEdge");
} else {
  await import("./rows");
}

export {};
