import { loadEnv } from "../scripts/load-env";
import { urlFor, workerName } from "./test-db";
loadEnv();
process.env.APP_ENV = "test";
// Each worker has its own copy of the test database (tests/test-db.ts).
process.env.DATABASE_URL = urlFor(workerName(process.env.VITEST_POOL_ID ?? "1"));
process.env.STORAGE_DRIVER = "local";
process.env.STORAGE_LOCAL_DIR = ".data/test-objects";
process.env.MAIL_DRIVER = "dev";
process.env.SCANNER_DRIVER = "dev";
process.env.APR_CALCULATOR = "wakeelboost-pricing@2026.1";
process.env.OFFER_PDF_CONVERTER = "none";
// Tests never call live providers, whatever the local .env holds; they substitute test doubles instead.
process.env.SEEDFI_ENABLED = "false";
process.env.SEEDFI_API_KEY = "";
process.env.PAYSTACK_ENABLED = "false";
process.env.PAYSTACK_SECRET_KEY = "";
process.env.PAYSTACK_TEST_MODE = "false";
process.env.PAYSTACK_DIRECT_DEBIT_ENABLED = "false";
