import "dotenv/config";

export default function setup() {
  const missing = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"].filter(
    (name) => !process.env[name],
  );

  if (missing.length > 0) {
    throw new Error(
      `Set ${missing.join(" and ")} in e2e/.env or the environment to run the live tests`,
    );
  }
}
