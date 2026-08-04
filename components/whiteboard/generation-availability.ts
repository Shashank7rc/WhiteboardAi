export const GENERATION_PAUSED_TOAST = {
  title: "Unfortunately, no AI credits are left to generate a video.",
  description: "Kindly check the Gallery section.",
} as const;

export function blockUnavailableGeneration({
  generationEnabled,
  notify,
  openGallery,
}: {
  generationEnabled: boolean;
  notify: () => void;
  openGallery: () => void;
}): boolean {
  if (generationEnabled) return false;
  notify();
  openGallery();
  return true;
}
