const SVG_NS = "http://www.w3.org/2000/svg";

const ICON_PATHS = Object.freeze({
  file: [
    "M6 2.5h5.5L15 6v9.5a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 5 15.5v-11A1.5 1.5 0 0 1 6.5 3",
    "M11.5 2.5V6H15",
  ],
  dir: [
    "M2.5 5.5A1.5 1.5 0 0 1 4 4h3l1.5 1.75H16A1.5 1.5 0 0 1 17.5 7.25v7.25A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5Z",
  ],
  image: [
    "M3 4.5A1.5 1.5 0 0 1 4.5 3h11A1.5 1.5 0 0 1 17 4.5v11a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15.5Z",
    "M6.75 7.75a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z",
    "M3.5 14.5l3.8-3.8a1 1 0 0 1 1.4 0l2.05 2.05 1.85-1.85a1 1 0 0 1 1.4 0l2.5 2.5",
  ],
  code: [
    "M7 6.5 3.5 10 7 13.5",
    "M13 6.5 16.5 10 13 13.5",
    "M11 4.5 9 15.5",
  ],
  url: [
    "M8 12 12 8",
    "M9.5 6.5 11.2 4.8a3 3 0 1 1 4.24 4.24L13.7 10.8",
    "M10.5 13.5 8.8 15.2a3 3 0 1 1-4.24-4.24L6.3 9.2",
  ],
  external: [
    "M11 3.5h5.5V9",
    "M16.5 3.5 9.5 10.5",
    "M14.5 11.5v3.5A1.5 1.5 0 0 1 13 16.5H5A1.5 1.5 0 0 1 3.5 15V7A1.5 1.5 0 0 1 5 5.5h3.5",
  ],
  eye: [
    "M2.5 10s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5Z",
    "M10 12.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Z",
  ],
  copy: [
    "M7.5 7.5h7A1.5 1.5 0 0 1 16 9v6.5A1.5 1.5 0 0 1 14.5 17h-7A1.5 1.5 0 0 1 6 15.5V9a1.5 1.5 0 0 1 1.5-1.5Z",
    "M13 7.5V5A1.5 1.5 0 0 0 11.5 3.5h-6A1.5 1.5 0 0 0 4 5v7.5A1.5 1.5 0 0 0 5.5 14H6",
  ],
  shield: [
    "M10 2.5 16 5v4.5c0 3.7-2.5 6.8-6 8-3.5-1.2-6-4.3-6-8V5l6-2.5Z",
    "M10 7.2v3.6",
    "M10 13.2h.01",
  ],
  close: ["M5.5 5.5 14.5 14.5", "M14.5 5.5 5.5 14.5"],
  chevronLeft: ["M12.5 4.5 7 10l5.5 5.5"],
  chevronRight: ["M7.5 4.5 13 10l-5.5 5.5"],
  zoomIn: [
    "M9 14.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11Z",
    "M13.2 13.2 16.5 16.5",
    "M9 6.8v4.4",
    "M6.8 9h4.4",
  ],
});

export function createIcon(doc, name, size = 14) {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("cqo-icon");

  const paths = ICON_PATHS[name] || ICON_PATHS.file;
  for (const d of paths) {
    const p = doc.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}
