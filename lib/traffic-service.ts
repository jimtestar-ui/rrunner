import * as Location from "expo-location";
import { Platform } from "react-native";
import { AppState, Destination, Driver_Location, TrafficColor, Traffic_Service_Result, Traffic_Threshold } from "@/types/traffic";

export function classifyTraffic(delayMinutes: number, threshold: Traffic_Threshold): TrafficColor {
  if (delayMinutes < threshold.greenMaxMinutes) return "GREEN";
  return delayMinutes <= threshold.redOverMinutes ? "YELLOW" : "RED";
}

// A reading must be recent and reasonably precise before it is used as a route origin.
const LOCATION_TIMEOUT_MS = 15000;
const MAX_LOCATION_AGE_MS = 5000;
const MAX_LOCATION_ACCURACY_METERS = 500;

async function getDriverLocation(): Promise<Driver_Location> {
  const permission = await Location.requestForegroundPermissionsAsync();
  if (permission.status !== "granted") throw new Error("LOCATION_PERMISSION");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Expo's web adapter permits cached browser positions indefinitely. Ask the browser
    // directly for a new one; native devices use Expo's current-position request.
    const request = Platform.OS === "web"
      ? new Promise<GeolocationPosition>((resolve, reject) => {
          if (typeof navigator === "undefined" || !navigator.geolocation) { reject(new Error("LOCATION_UNAVAILABLE")); return; }
          navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, maximumAge: 0, timeout: LOCATION_TIMEOUT_MS });
        })
      : Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High, timeInterval: 1000 });
    const location = await Promise.race([
      request.catch(() => { throw new Error("LOCATION_UNAVAILABLE"); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("LOCATION_TIMEOUT")), LOCATION_TIMEOUT_MS); }),
    ]);
    const { latitude, longitude, accuracy } = location.coords;
    const age = Date.now() - location.timestamp;
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180 ||
        !Number.isFinite(location.timestamp) || age > MAX_LOCATION_AGE_MS || age < -5000 ||
        (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > MAX_LOCATION_ACCURACY_METERS))) {
      throw new Error("LOCATION_NOT_CURRENT");
    }
    return { latitude, longitude, accuracyMeters: accuracy ?? undefined, capturedAt: new Date(location.timestamp).toISOString() };
  } finally {
    clearTimeout(timer);
  }
}

async function backendTrafficService(origin: Driver_Location, state: AppState): Promise<Traffic_Service_Result[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(`${state.trafficServiceUrl.replace(/\/$/, "")}/traffic/refresh`, {
      method: "POST", signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        Driver_Location: origin,
        destinations: state.destinations.map(({ id, latitude, longitude }) => ({ id, latitude, longitude })),
      }),
    });
    if (!response.ok) throw new Error("TRAFFIC_UNAVAILABLE");
    const data = await response.json();
    if (!Array.isArray(data.results)) throw new Error("TRAFFIC_UNAVAILABLE");
    return data.results;
  } finally {
    clearTimeout(timeout);
  }
}

function validResult(result: Traffic_Service_Result | undefined): result is Traffic_Service_Result {
  return Boolean(result && [result.delayMinutes, result.etaMinutes, result.normalMinutes].every(
    (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
  ) && typeof result.alternateRouteExists === "boolean");
}

function unavailable(destination: Destination, source: AppState["trafficDataSource"]): Destination {
  // Old demo values must never become last-known real traffic.
  if (source !== "REAL") return {
    ...destination, status: "UNKNOWN", trafficColor: "UNKNOWN",
    delayMinutes: null, etaMinutes: null, normalMinutes: null,
    alternateRouteExists: null, congestionSegments: [], lastKnownGood: undefined, updatedAt: undefined,
    warning: "Traffic unavailable.",
  };
  return { ...destination, status: destination.delayMinutes !== null ? "STALE" : "UNKNOWN", warning: "Traffic unavailable. Refresh to check again." };
}

const ARRIVAL_RADIUS_METERS = 50;

function isNearby(origin: Driver_Location, { latitude, longitude }: Destination) {
  if (latitude == null || longitude == null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return false;
  const radians = Math.PI / 180;
  const a = Math.sin((latitude - origin.latitude) * radians / 2) ** 2 +
    Math.cos(origin.latitude * radians) * Math.cos(latitude * radians) *
    Math.sin((longitude - origin.longitude) * radians / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a)) <= ARRIVAL_RADIUS_METERS;
}

export async function refreshAllTraffic(state: AppState): Promise<AppState> {
  const active = state.destinations;
  const activeIds = new Set(active.map((item) => item.id));
  if (!active.length) return state;
  try {
    const origin = await getDriverLocation();
    const nearby = new Set(active.filter(item => isNearby(origin, item)).map(item => item.id));
    const precise = origin.accuracyMeters != null && origin.accuracyMeters <= ARRIVAL_RADIUS_METERS;
    const routed = active.filter(item => !nearby.has(item.id));
    // A failed route lookup must not invalidate a locally confirmed arrival.
    const results = routed.length
      ? await backendTrafficService(origin, { ...state, destinations: routed }).catch(() => [])
      : [];
    const checkedAt = new Date().toISOString();
    let successCount = 0;
    const destinations = state.destinations.map((destination) => {
      if (!activeIds.has(destination.id)) return destination;
      if (nearby.has(destination.id)) {
        if (!precise) return { ...unavailable(destination, "UNKNOWN"), atLocation: false, warning: "Location uncertain" };
        successCount++;
        const arrived: Destination = {
          ...destination, atLocation: true, status: "READY", trafficColor: "GREEN",
          delayMinutes: 0, etaMinutes: 0, normalMinutes: 0, alternateRouteExists: null,
          congestionSegments: [], warning: undefined, updatedAt: checkedAt, lastKnownGood: undefined,
        };
        return arrived;
      }
      const matches = results.filter((item) => item?.destinationId === destination.id);
      const result = matches.length === 1 ? matches[0] : undefined;
      if (!validResult(result)) return unavailable(destination, state.trafficDataSource);
      successCount++;
      const next: Destination = {
        ...destination, status: "READY", atLocation: false,
        trafficColor: classifyTraffic(result.delayMinutes, state.Traffic_Threshold),
        delayMinutes: result.delayMinutes, etaMinutes: result.etaMinutes, normalMinutes: result.normalMinutes,
        alternateRouteExists: result.alternateRouteExists,
        congestionSegments: Array.isArray(result.congestionSegments) ? result.congestionSegments : [],
        warning: result.alternateRouteExists ? undefined : "No alternate route",
        updatedAt: checkedAt,
      };
      const { lastKnownGood: _previous, ...snapshot } = next;
      return { ...next, lastKnownGood: snapshot };
    });
    return {
      ...state, Driver_Location: origin, destinations,
      trafficDataSource: successCount ? "REAL" : state.trafficDataSource === "DEMO" ? "UNKNOWN" : state.trafficDataSource,
      refreshStatus: successCount === active.length ? "READY" : "ERROR",
      lastRefreshAt: successCount ? checkedAt : state.lastRefreshAt,
      errorMessage: nearby.size && !precise ? "Location uncertain. Enable precise location and refresh when parked."
        : successCount === active.length ? undefined : `Traffic unavailable for ${active.length - successCount} locations. Old results are marked.`,
    };
  } catch (error) {
    const permission = error instanceof Error && error.message === "LOCATION_PERMISSION";
    const locationProblem = error instanceof Error && ["LOCATION_NOT_CURRENT", "LOCATION_TIMEOUT", "LOCATION_UNAVAILABLE"].includes(error.message);
    return {
      ...state, refreshStatus: permission ? "USER_ACTION_REQUIRED" : "ERROR",
      destinations: state.destinations.map((destination) => activeIds.has(destination.id) ? unavailable(destination, state.trafficDataSource) : destination),
      trafficDataSource: state.trafficDataSource === "DEMO" ? "UNKNOWN" : state.trafficDataSource,
      errorMessage: permission ? "Allow location access to check traffic." : locationProblem ? "Could not get your current location. Turn on precise location and try again when parked." : "Could not refresh traffic. Old results are marked. Try again when parked.",
    };
  }
}

export const errorHandlingMatrix = [
  { event: "Traffic unavailable", appReaction: "Keep the last result, mark it old, and show a warning. Never substitute demo traffic." },
  { event: "Location unavailable", appReaction: "Keep the last result and allow another check when location is available." },
  { event: "No alternate route", appReaction: "Use the extra-minute limits for traffic colors. Route details keep the alternate-route information." },
];
