const express = require("express");
const axios = require("axios");
const Route = require("../models/Route");
const router = express.Router();

const OSRM = "https://router.project-osrm.org/route/v1/driving/";
const OPENTOPO = "https://api.opentopodata.org/v1/test-dataset";
const OPENMETEO = "https://api.open-meteo.com/v1/forecast";
const OPENCHARGEMAP = "https://api.openchargemap.io/v3/poi/";
const ML_SERVICE = process.env.ML_SERVICE_URL || "http://localhost:8000/predict";

const geo = async (place) => {
  const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(place)}`;
  const { data } = await axios.get(url, { headers: { 'User-Agent': 'route-battery-opt/1.0' }});
  if(!data || data.length===0) throw new Error('Geocode failed for '+place);
  return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
};

const getRoutesOSRM = async (startCoord, endCoord) => {
  const url = `${OSRM}${startCoord.lng},${startCoord.lat};${endCoord.lng},${endCoord.lat}?overview=full&geometries=geojson&alternatives=true`;
  const { data } = await axios.get(url);
  const routes = (data.routes || []).map((r, i) => ({
    id: i+1,
    distance_km: parseFloat((r.distance / 1000).toFixed(2)),
    duration_min: Math.round(r.duration / 60),
    geometry: r.geometry
  }));
  // Ensure at least one route
  if(routes.length===0) {
    routes.push({
      id: 1,
      distance_km: Math.hypot(endCoord.lat-startCoord.lat, endCoord.lng-startCoord.lng)*111,
      duration_min: Math.round((routes.distance_km || 100)/60*60),
      geometry: { type: 'LineString', coordinates: [[startCoord.lng,startCoord.lat],[endCoord.lng,endCoord.lat]] }
    });
  }
  return routes;
};

const sampleCoordsFromGeojson = (geometry, n=10) => {
  if(!geometry || geometry.type !== 'LineString') return [];
  const coords = geometry.coordinates;
  const step = Math.max(1, Math.floor(coords.length / n));
  return coords.filter((c, i) => i % step === 0).map(c => ({ lat: c[1], lng: c[0] }));
};

const getElevation = async (coords) => {
  try {
    if(!coords || coords.length===0) return 0;
    const locStr = coords.map(c => `${c.lat},${c.lng}`).join('|');
    const url = `${OPENTOPO}?locations=${locStr}`;
    const { data } = await axios.get(url);
    const vals = (data.results || []).map(r => r.elevation || 0);
    let gain = 0;
    for(let i=1;i<vals.length;i++){
      const diff = vals[i]-vals[i-1];
      if(diff>0) gain += diff;
    }
    return gain;
  } catch (e) {
    return 0;
  }
};

const getWeather = async (lat, lon) => {
  try {
    const url = `${OPENMETEO}?latitude=${lat}&longitude=${lon}&hourly=temperature_2m,precipitation,wind_speed_10m&current_weather=true`;
    const { data } = await axios.get(url);
    // choose current_weather if available
    const temp = data.current_weather ? data.current_weather.temperature : (data.hourly && data.hourly.temperature_2m ? data.hourly.temperature_2m[0] : 25);
    const wind = data.current_weather ? data.current_weather.windspeed : (data.hourly && data.hourly.wind_speed_10m ? data.hourly.wind_speed_10m[0] : 0);
    const precip = (data.hourly && data.hourly.precipitation) ? data.hourly.precipitation[0] : 0;
    return { temp_c: temp, wind_speed_m_s: wind, precipitation_mm: precip };
  } catch (e) {
    return { temp_c:25, wind_speed_m_s:0, precipitation_mm:0 };
  }
};

const getChargingStations = async (lat, lon) => {
  try {
    const url = `${OPENCHARGEMAP}?output=json&latitude=${lat}&longitude=${lon}&distance=40&maxresults=5`;
    const { data } = await axios.get(url);
    return (data || []).map(s => ({ name: s.AddressInfo ? s.AddressInfo.Title : 'Unknown', distance_km: s.AddressInfo ? s.AddressInfo.Distance : null }));
  } catch (e) {
    return [];
  }
};

router.post("/route", async (req, res) => {
  try {
    const { start, end, vehicle } = req.body;
    const startCoord = await geo(start);
    const endCoord = await geo(end);

    const allRoutes = await getRoutesOSRM(startCoord, endCoord);

    const enriched = [];
    for (const r of allRoutes) {
      const sampleCoords = sampleCoordsFromGeojson(r.geometry, 15);
      const elevGain = await getElevation(sampleCoords);
      const mid = sampleCoords[Math.floor(sampleCoords.length/2)] || { lat:(startCoord.lat+endCoord.lat)/2, lng:(startCoord.lng+endCoord.lng)/2 };
      const weather = await getWeather(mid.lat, mid.lng);
      const chargers = await getChargingStations(mid.lat, mid.lng);

      enriched.push({
        id: r.id,
        distance_km: r.distance_km,
        duration_min: r.duration_min,
        elevation_gain_m: elevGain,
        temp_c: weather.temp_c,
        wind_speed_m_s: weather.wind_speed_m_s,
        precipitation_mm: weather.precipitation_mm,
        charging_stations: chargers,
        num_chargers: (chargers || []).length,
        geometry: r.geometry
      });
    }

    const mlPayload = enriched.map(r => ({
      id: r.id,
      features: [
        r.distance_km,
        r.duration_min,
        r.elevation_gain_m,
        r.temp_c === null ? 25 : r.temp_c,
        r.wind_speed_m_s === null ? 0 : r.wind_speed_m_s,
        r.precipitation_mm || 0,
        r.num_chargers || 0,
        vehicle && vehicle.battery_kWh ? vehicle.battery_kWh : 40,
        vehicle && vehicle.range_km ? vehicle.range_km : 320
      ]
    }));

    const mlRes = await axios.post(ML_SERVICE, { routes: mlPayload }, { timeout: 20000 });
    const preds = mlRes.data && mlRes.data.predictions ? mlRes.data.predictions : [];

    const all_with_preds = enriched.map(r => {
      const p = preds.find(x => x.id === r.id);
      return {
        ...r,
        battery_usage_percent: p ? p.battery_usage_percent : null,
        traffic: p ? p.traffic : 'Unknown'
      };
    });

    const sorted = all_with_preds.slice().sort((a,b) => {
      if(a.battery_usage_percent === null) return 1;
      if(b.battery_usage_percent === null) return -1;
      if(a.battery_usage_percent !== b.battery_usage_percent) return a.battery_usage_percent - b.battery_usage_percent;
      return a.duration_min - b.duration_min;
    });

    const best = sorted[0];

    // Save to DB (optional)
    try {
      await Route.create({
        startAddress: start,
        endAddress: end,
        startCoord,
        endCoord,
        roadDistance: best ? best.distance_km : null,
        roadGeometry: best ? best.geometry : null
      });
    } catch(e){ console.warn('DB save failed', e.message); }

    const output = {
      best_route: {
        route_id: best ? best.id : null,
        distance_km: best ? best.distance_km : null,
        duration_min: best ? best.duration_min : null,
        predicted_battery_usage_percent: best ? best.battery_usage_percent : null,
        charging_stations: best ? (best.charging_stations || []).map(c=>c.name) : []
      },
      all_routes: all_with_preds.map(r => ({
        id: r.id,
        battery_usage_percent: r.battery_usage_percent,
        traffic: r.traffic || 'Unknown'
      })),
      recommended: best ? `Route ${best.id}` : null
    };

    const accept = req.headers.accept || '';
    if(accept.includes('text/html')){
      return res.render('result', { input: req.body, output, routes: all_with_preds });
    }
    res.json(output);

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Internal error' });
  }
});

module.exports = router;
