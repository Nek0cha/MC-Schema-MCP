/**
 * The 3D viewer page. It is static: the module script at /client/viewer.js reads
 * the URL parameters (project, view, clipY, clipMinY, focus, margin, cut, ui, ortho, markers,
 * grid, ao, highlight) itself.
 * three.js is resolved through the import map from /vendor/three/.
 */
export function buildViewer3dHtml(): string {
  const importMap = {
    imports: {
      three: '/vendor/three/build/three.module.js',
      'three/addons/': '/vendor/three/examples/jsm/'
    }
  };
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>MC Schema 3D Preview</title>
<style>
  html, body { margin: 0; height: 100%; font-family: system-ui, sans-serif; background: #1e1e1e; color: #eee; overflow: hidden; }
  #toolbar { position: fixed; top: 0; left: 0; right: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 12px; background: rgba(42,42,42,0.9); box-sizing: border-box; z-index: 5; font-size: 13px; }
  #toolbar button, #toolbar a.btn { background: #3a3a3a; color: #eee; border: 1px solid #555; border-radius: 4px; padding: 3px 9px; cursor: pointer; font-size: 13px; text-decoration: none; }
  #toolbar button:hover, #toolbar a.btn:hover { background: #4a4a4a; }
  #toolbar button.active { background: #2f6fb0; border-color: #5aa0e0; }
  #toolbar input[type=range] { width: 160px; }
  #presets { display: flex; gap: 4px; flex-wrap: wrap; }
  .muted { color: #aaa; }
  #assets.bad { color: #ffb36b; }
  #canvas { position: fixed; inset: 0; display: block; width: 100vw; height: 100vh; }
  #tooltip { position: fixed; pointer-events: none; background: rgba(0,0,0,0.85); color: #fff; padding: 4px 8px; border-radius: 4px; font-size: 12px; display: none; white-space: nowrap; z-index: 10; }
  #unresolved { position: fixed; left: 12px; bottom: 12px; max-width: 40vw; max-height: 30vh; overflow: auto; background: rgba(60,0,60,0.85); border: 1px solid #f800f8; border-radius: 4px; padding: 6px 10px; font-size: 12px; display: none; z-index: 5; }
  #message { position: fixed; right: 12px; bottom: 12px; font-size: 12px; color: #ddd; background: rgba(0,0,0,0.6); padding: 4px 8px; border-radius: 4px; display: none; z-index: 5; }
  body.no-ui .ui { display: none !important; }
  #toolbar input[type=text] { width: 130px; background: #1e1e1e; color: #eee; border: 1px solid #555; border-radius: 4px; padding: 2px 6px; font-size: 12px; }
  .group { display: inline-flex; align-items: center; gap: 4px; }
  #compass { position: fixed; right: 14px; top: 52px; width: 56px; height: 56px; border-radius: 50%; background: rgba(0,0,0,0.55); border: 1px solid #888; z-index: 6; display: none; }
  #compass .needle { position: absolute; left: 50%; top: 50%; width: 0; height: 0; transform-origin: 0 0; }
  #compass .needle span { position: absolute; left: -7px; top: -27px; width: 14px; text-align: center; font: bold 13px system-ui, sans-serif; color: #ff5a5a; }
  #compass .needle i { position: absolute; left: -1px; top: -16px; width: 2px; height: 16px; background: #ff5a5a; }
  #help { position: fixed; inset: 0; background: rgba(0,0,0,0.6); display: none; align-items: center; justify-content: center; z-index: 20; }
  #help.open { display: flex; }
  #help .card { background: #2a2a2a; border: 1px solid #555; border-radius: 6px; padding: 16px 20px; max-width: 560px; font-size: 13px; line-height: 1.6; }
  #help kbd { background: #444; border: 1px solid #666; border-radius: 3px; padding: 0 5px; font-size: 12px; }
  #help table { border-collapse: collapse; }
  #help td { padding: 1px 10px 1px 0; vertical-align: top; }
</style>
</head>
<body>
  <canvas id="canvas"></canvas>
  <div id="toolbar" class="ui">
    <strong id="projectName">-</strong>
    <span class="muted" id="dims" title="Size of the build (x by y by z)"></span>
    <span class="muted">rev <span id="revision">0</span></span>
    <span id="assets" class="muted"></span>
    <span id="presets"></span>
    <button id="ortho" title="Orthographic projection (top view) [O]">Ortho</button>
    <span class="group muted" title="Only draw blocks between these heights ([ and ] move the top)">Y
      <input id="clipMin" type="range" min="0" max="0" value="0">
      <span id="clipLabel">all</span>
      <input id="clip" type="range" min="0" max="0" value="0">
    </span>
    <span class="group">
      <input id="highlight" type="text" placeholder="highlight e.g. *_lantern" title="Show where these blocks are, even behind walls. Comma separated; * is a wildcard. [H]">
      <span id="highlightCount" class="muted"></span>
    </span>
    <label class="muted" title="Coordinate labels, bounding box and compass [G]"><input id="gridToggle" type="checkbox"> Grid</label>
    <label class="muted" title="Ambient occlusion: darken corners [L]"><input id="aoToggle" type="checkbox" checked> Shade</label>
    <label class="muted" title="Raid map markers [M]"><input id="markersToggle" type="checkbox" checked> Markers</label>
    <button id="shot" title="Save the view as PNG [P]">Save PNG</button>
    <button id="helpButton" title="Controls [?]">?</button>
    <a class="btn" id="link2d" href="/2d">2D layers</a>
  </div>
  <div id="tooltip"></div>
  <div id="unresolved" class="ui"></div>
  <div id="message" class="ui"></div>
  <div id="compass"><div class="needle"><i></i><span>N</span></div></div>
  <div id="help" class="ui">
    <div class="card">
      <strong>Controls</strong>
      <table>
        <tr><td>Left drag / right drag / wheel</td><td>orbit / pan / zoom</td></tr>
        <tr><td>Hover</td><td>coordinates and block state</td></tr>
        <tr><td>Click</td><td>copy "x, y, z"</td></tr>
        <tr><td><kbd>Shift</kbd> + click twice</td><td>select a box: shows its size and copies {"from", "to"} for the build tools</td></tr>
        <tr><td><kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> / <kbd>Q</kbd> <kbd>E</kbd></td><td>move forward, left, back, right / down, up (<kbd>Shift</kbd>: faster)</td></tr>
        <tr><td><kbd>1</kbd>-<kbd>9</kbd></td><td>view presets (top, iso_ne, iso_nw, iso_se, iso_sw, north, south, east, west)</td></tr>
        <tr><td><kbd>F</kbd></td><td>frame the build again</td></tr>
        <tr><td><kbd>O</kbd></td><td>orthographic top view</td></tr>
        <tr><td><kbd>[</kbd> <kbd>]</kbd></td><td>lower / raise the top cut (<kbd>Shift</kbd>: the bottom cut)</td></tr>
        <tr><td><kbd>H</kbd></td><td>type blocks to highlight</td></tr>
        <tr><td><kbd>G</kbd> <kbd>L</kbd> <kbd>M</kbd></td><td>grid and compass / shading / markers</td></tr>
        <tr><td><kbd>P</kbd></td><td>save a PNG</td></tr>
        <tr><td><kbd>Esc</kbd></td><td>clear the selection, close this help</td></tr>
      </table>
    </div>
  </div>
<script>
  (function () {
    var params = new URLSearchParams(location.search);
    var project = params.get('project');
    document.getElementById('link2d').href = '/2d' + (project ? '?project=' + encodeURIComponent(project) : '');
  })();
</script>
<script type="importmap">${JSON.stringify(importMap)}</script>
<script type="module" src="/client/viewer.js"></script>
</body>
</html>`;
}
