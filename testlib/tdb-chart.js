// Builds an ELD .tdb thread chart byte by byte, without the app's own reader, so the tests check one against
// the other. Brands, numbers and names given to it are invented. The layout is in the Thread Charts app's FORMATS.md.
const string = (text) => {
  const raw = Buffer.from(text, "latin1"), length = Buffer.alloc(2);
  length.writeUInt16LE(raw.length + 1);
  return Buffer.concat([length, raw, Buffer.from([0])]);
};
// threads: [{ code, name, rgb: [r, g, b], brand }] (the brand is the chart's name unless given). Version 1, or 3
// with its different fixed bytes and a table after the threads.
function tdbChart(chartName, threads, version = 1) {
  const v3 = version === 3, count = Buffer.alloc(4);
  count.writeUInt32LE(threads.length);
  return Buffer.concat([
    Buffer.from("PTT1"), Buffer.from([version, version, 0, 0, 0]), string(chartName), count,
    ...threads.flatMap(t => [
      Buffer.from([2, v3 ? 0x49 : 0, 0, 0, 0]), string(t.brand === undefined ? chartName : t.brand), string(t.name), string(t.code),
      Buffer.from([0, 0, 0, 0, 0, 0, 8, 0x40, 0, 0, 0, 0]), Buffer.from([...t.rgb, 1]),
      Buffer.from(v3 ? [0, 0, 0, 0, 0, 0x9d, 0, 0, 0xb4, 0, 0x3c] : [0, 0, 0, 0, 0, 0x1e, 0, 0, 0, 0, 0x3c]),
    ]),
    v3 ? Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 7) % 256)) : Buffer.from([0]),
  ]);
}
module.exports = { tdbChart };
