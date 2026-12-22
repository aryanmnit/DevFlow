// Imported first by main.ts so instrumentation patches modules before they load.
import { startTracing } from './tracing';

export const tracing = startTracing();
