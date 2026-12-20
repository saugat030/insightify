import { loadEnvConfig } from "@next/env";

// Plain Node doesn't read .env files. Load them the way `next dev` does
// (.env.local over .env). In production the container env is already set.
if (process.env.NODE_ENV !== "production") {
  loadEnvConfig(process.cwd(), true);
}
