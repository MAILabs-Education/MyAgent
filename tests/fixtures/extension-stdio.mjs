import { createInterface } from "node:readline";
import { answer } from "./extension-echo.mjs";

for await (const line of createInterface({ input: process.stdin })) {
  const response = answer(JSON.parse(line), process.env.ORBIT_FIXTURE_SECRET);
  if (response) process.stdout.write(JSON.stringify(response) + "\n");
}
