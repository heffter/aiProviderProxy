/**
 * Defaults that code outside the schema needs by value.
 *
 * The schema is the one place a default is declared; a default lives here
 * only when something that must not load the schema reads it too, and the
 * schema then takes it from here.
 */

/** `routing.dynamic.overflowMonthlyUsd`: the monthly overflow cap, USD. */
export const DEFAULT_OVERFLOW_MONTHLY_USD = 60;
