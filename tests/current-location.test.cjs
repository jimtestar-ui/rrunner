const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
function load(location, platform, fetch, navigator) {
  const source = fs.readFileSync("lib/traffic-service.ts", "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", "fetch", "navigator", code)((name) => {
    if (name === "expo-location") return location;
    if (name === "react-native") return { Platform: { OS: platform } };
    throw new Error("Unexpected import " + name);
  }, module, module.exports, fetch, navigator);
  return module.exports;
}
const destination = { id: "a", latitude: 42.1, longitude: -83, status: "READY", trafficColor: "GREEN", delayMinutes: 1, etaMinutes: 11, normalMinutes: 10, congestionSegments: [], alternateRouteExists: true };
const state = { destinations: [destination], trafficServiceUrl: "https://test.invalid", trafficDataSource: "REAL", Traffic_Threshold: { greenMaxMinutes: 5, redOverMinutes: 15 }, refreshStatus: "READY", lastRefreshAt: "2020-01-01T00:00:00Z" };
const location = { requestForegroundPermissionsAsync: async () => ({ status: "granted" }), Accuracy: { High: 4 } };
const response = { ok: true, json: async () => ({ results: [{ destinationId: "a", delayMinutes: 3, etaMinutes: 13, normalMinutes: 10, alternateRouteExists: false }] }) };

test("each refresh sends its new device location", async () => {
  const positions = [[42, -83], [41.5, -82.25]], origins = [];
  const traffic = load({ ...location, getCurrentPositionAsync: async () => { const [latitude, longitude] = positions.shift(); return { coords: { latitude, longitude, accuracy: 20 }, timestamp: Date.now() }; } }, "android", async (_url, options) => { origins.push(JSON.parse(options.body).Driver_Location); return response; });
  await traffic.refreshAllTraffic(state);
  await traffic.refreshAllTraffic(state);
  assert.deepEqual(origins.map(p => [p.latitude, p.longitude]), [[42, -83], [41.5, -82.25]]);
});
test("stale or imprecise locations cannot be sent as current", async () => {
  for (const item of [{ timestamp: Date.now() - 60000, accuracy: 20 }, { timestamp: Date.now(), accuracy: 1000 }]) {
    let requests = 0;
    const traffic = load({ ...location, getCurrentPositionAsync: async () => ({ coords: { latitude: 42, longitude: -83, accuracy: item.accuracy }, timestamp: item.timestamp }) }, "android", async () => { requests++; });
    const result = await traffic.refreshAllTraffic(state);
    assert.equal(requests, 0); assert.equal(result.destinations[0].status, "STALE");
  }
});
test("browser explicitly forbids cached locations", async () => {
  let options;
  const navigator = { geolocation: { getCurrentPosition: (ok, _error, opts) => { options = opts; ok({ coords: { latitude: 42, longitude: -83, accuracy: 20 }, timestamp: Date.now() }); } } };
  const traffic = load(location, "web", async () => response, navigator);
  assert.equal((await traffic.refreshAllTraffic(state)).refreshStatus, "READY");
  assert.equal(options.maximumAge, 0);
});
test("a traffic service failure does not invent demo traffic", async () => {
  const traffic = load({ ...location, getCurrentPositionAsync: async () => ({ coords: { latitude: 42, longitude: -83, accuracy: 20 }, timestamp: Date.now() }) }, "android", async () => { throw new Error("offline"); });
  const result = await traffic.refreshAllTraffic(state);
  assert.equal(result.destinations[0].status, "STALE");
  assert.equal(result.lastRefreshAt, state.lastRefreshAt);
});

test("one refresh skips nearby destinations and routes only distant ones", async () => {
  const sent = [];
  const traffic = load({ ...location, getCurrentPositionAsync: async () => ({
    coords: { latitude: 42, longitude: -83, accuracy: 15 }, timestamp: Date.now()
  }) }, "android", async (_, options) => { sent.push(JSON.parse(options.body).destinations.map(d => d.id)); return response; });
  const home = { ...destination, id: "home", latitude: 42.0004 };
  const result = await traffic.refreshAllTraffic({ ...state, destinations: [home, destination] });
  assert.equal(result.destinations[0].atLocation, true);
  assert.equal(result.destinations[0].etaMinutes, 0);
  assert.equal(result.destinations[0].delayMinutes, 0);
  assert.equal(result.destinations[1].delayMinutes, 3);
  await traffic.refreshAllTraffic({ ...state, destinations: [home] });
  assert.deepEqual(sent, [["a"]]);
});
test("low precision cannot confirm an arrival", async () => {
  const traffic = load({ ...location, getCurrentPositionAsync: async () => ({
    coords: { latitude: 42.1, longitude: -83, accuracy: 80 }, timestamp: Date.now()
  }) }, "android", async () => response);
  const result = await traffic.refreshAllTraffic(state);
  assert.equal(result.destinations[0].warning, "Location uncertain");
  assert.equal(result.destinations[0].delayMinutes, null);
});
