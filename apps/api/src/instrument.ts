// Imported first by main.ts so instrumentation patches modules before they load.
import { startTracing } from './telemetry/tracing';

export const tracing = startTracing();
