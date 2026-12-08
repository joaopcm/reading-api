const port = process.env.PORT ?? '3000';

try {
  const response = await fetch(`http://localhost:${port}/health`);
  process.exit(response.ok ? 0 : 1);
} catch {
  process.exit(1);
}
