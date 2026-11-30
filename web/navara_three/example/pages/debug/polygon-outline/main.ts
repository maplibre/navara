// ?m=snippet runs the docs snippet as written; otherwise the debug rig.
if (new URLSearchParams(location.search).get("m") === "snippet") {
  await import("./snippet");
} else {
  await import("./rig");
}

export {};
