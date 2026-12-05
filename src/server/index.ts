// Keep locally uploaded document excerpts out of any inherited tracing configuration.
for (const variable of ["LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2", "LANGCHAIN_VERBOSE", "LANGSMITH_TRACING", "LANGSMITH_TRACING_V2"]) {
  delete process.env[variable];
}

const { buildApp } = await import("./app.js");

const app = await buildApp();
try {
  const address = await app.listen({ host: "127.0.0.1", port: 4173 });
  process.stdout.write(`Orbit: ${address}\n`);
} catch (error) {
  process.stderr.write(error instanceof Error && "code" in error && error.code === "EADDRINUSE"
    ? "Порт 4173 уже используется. Остановите другой процесс и запустите Orbit снова.\n"
    : "Локальный сервер Orbit не удалось запустить.\n");
  await app.close();
  process.exitCode = 1;
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => { void app.close(); });
}
