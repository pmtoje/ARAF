/**
 * Platform limit (Dec 2026): no transaction above ₦50,000,000 is processed on ARAF, whatever the product,
 * approval policy or configuration. Checked at draft, submission, product configuration, booking and payment.
 */
export const PLATFORM_MAX_KOBO = 5_000_000_000;
export const PLATFORM_MAX_MESSAGE = "ARAF does not process transactions above ₦50,000,000.00.";
export const overPlatformMax = (kobo: number | null | undefined) => typeof kobo === "number" && kobo > PLATFORM_MAX_KOBO;

/**
 * Only WakeelBoost may be requested at exactly ₦50,000,000; every other product must be below it (Dec 2026).
 */
export const BELOW_MAX_MESSAGE = "Only WakeelBoost can be requested at ₦50,000,000.00. Other products must be below ₦50,000,000.00.";
export const atOrOverRetailMax = (kobo: number | null | undefined) => typeof kobo === "number" && kobo >= PLATFORM_MAX_KOBO;
