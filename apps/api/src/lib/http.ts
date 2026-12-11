import axios from "axios";
import http from "http";
import https from "https";
import { safeLookup } from "./ssrf.js";
export const httpClient = axios.create({
  httpAgent: new http.Agent({ keepAlive: true, lookup: safeLookup }),
  httpsAgent: new https.Agent({ keepAlive: true, lookup: safeLookup }),
  // A redirect could move a safe public URL to an internal address without
  // giving the monitor worker a chance to validate the new destination.
  maxRedirects: 0,
  validateStatus: (status) => status < 500,
});
