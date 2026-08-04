import assert from "node:assert/strict";
import { test } from "node:test";

import {
  blockUnavailableGeneration,
  GENERATION_PAUSED_TOAST,
} from "../components/whiteboard/generation-availability";

test("paused generation notifies once and opens the gallery once", () => {
  let notifications = 0;
  let galleryOpens = 0;

  const blocked = blockUnavailableGeneration({
    generationEnabled: false,
    notify: () => {
      notifications += 1;
    },
    openGallery: () => {
      galleryOpens += 1;
    },
  });

  assert.equal(blocked, true);
  assert.equal(notifications, 1);
  assert.equal(galleryOpens, 1);
  assert.equal(
    GENERATION_PAUSED_TOAST.title,
    "Unfortunately, no AI credits are left to generate a video.",
  );
  assert.equal(GENERATION_PAUSED_TOAST.description, "Kindly check the Gallery section.");
});

test("enabled generation continues without notification or redirection", () => {
  let notifications = 0;
  let galleryOpens = 0;

  const blocked = blockUnavailableGeneration({
    generationEnabled: true,
    notify: () => {
      notifications += 1;
    },
    openGallery: () => {
      galleryOpens += 1;
    },
  });

  assert.equal(blocked, false);
  assert.equal(notifications, 0);
  assert.equal(galleryOpens, 0);
});
