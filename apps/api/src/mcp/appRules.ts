// Rules for what a connected app may write, on top of the website's own (docs/PRODUCT_SPEC.md 4.13).
import { z } from "zod";

/** Text that others read later, also in alerts. Without the characters that can't be seen. */
const NAME = /^(?:(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{M}\p{N} ._\-/()&+#:'])+$/u;

export const appName = z.string().min(1).max(60)
  .regex(NAME, "A name can only have letters, digits, spaces and . _ - / ( ) & + # : '")
  .refine((n) => /\S/.test(n), "A name can't be empty")
  .refine((n) => !n.includes("://"), "A name can't hold an address");

/** Query strings and user names hold keys, and a long address carries data out. */
export const appTarget = z.string().min(1).max(300)
  .refine((t) => !/[?#]/.test(t), "The address can't have a query string or a fragment. Such an address can be set on the website")
  .refine((t) => !/^[^/\\]*[/\\]{2}[^/\\]*@/.test(t), "The address can't have a user name")
  .refine((t) => !/[\s\p{C}]/u.test(t), "The address can't have spaces or invisible characters");

const DAYS_AND_MONTHS = "SUN|MON|TUE|WED|THU|FRI|SAT|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC";
const CRON_FIELD = `(?:(?:${DAYS_AND_MONTHS})(?![A-Z])|[0-9*/,-])+`;
const CRON = new RegExp(`^${CRON_FIELD}(?: +${CRON_FIELD}){4}$`, "i");

/** Five fields without other words. The website's own check accepts five English words. */
export const isStrictCron = (e: string): boolean => e.length <= 100 && CRON.test(e);
export const appCron = z.string().max(100)
  .refine(isStrictCron, "A cron expression has five fields with only numbers, * / , - and names of days and months such as MON or JAN");
