import { AuthAbuseError } from "../authAbuseErrors.js";

const MAX_ACTIVE_WORK = 4;
let activeWork = 0;

export async function runPasswordWork<T>(work: () => Promise<T>): Promise<T> {
  if (activeWork >= MAX_ACTIVE_WORK) throw new AuthAbuseError("AUTH_BUSY", 2);
  activeWork++;
  try {
    return await work();
  } finally {
    activeWork--;
  }
}
