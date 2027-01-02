// Läuft stündlich von selbst (Netlify Scheduled Function): verschickt morgens, was nachts gewartet hat,
// und schaltet abgelaufene Turnier-Runden weiter. Die Arbeit steckt in api.mjs.
import { pushTick } from "./api.mjs";
export default async () => { await pushTick(); };
export const config = { schedule: "2 * * * *" };
