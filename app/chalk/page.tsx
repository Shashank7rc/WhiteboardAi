import ClientApp from "../ClientApp";

export default function Page() {
  const convexUrl =
    process.env.NEXT_PUBLIC_CONVEX_URL ||
    process.env.VITE_CONVEX_URL ||
    process.env.CONVEX_URL ||
    "";

  // Keep the complete authenticated studio available while paid generation is
  // paused. ClientApp blocks create/resume/regenerate attempts, explains why,
  // and opens the existing gallery. /showcase remains the backend-independent
  // path for visitors who do not want to sign in.
  const generationEnabled = (process.env.NEXT_PUBLIC_DEMO ?? "off").trim().toLowerCase() === "on";

  return <ClientApp convexUrl={convexUrl} generationEnabled={generationEnabled} />;
}
