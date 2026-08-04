# Third-party notices

Chalk's source code is licensed under the MIT License in `LICENSE`. That license does not replace the licenses of the third-party artwork, fonts, or software listed below. When redistributing Chalk, keep this notice and comply with each upstream license.

## OpenMoji

Files under `assets/vendor/openmoji/` contain artwork from **OpenMoji**, the open-source emoji and icon project.

- Project: https://openmoji.org/
- Source: https://github.com/hfg-gmuend/openmoji
- Version represented by the checked-in manifest: OpenMoji 17.0.0
- License: Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)
- License text: https://creativecommons.org/licenses/by-sa/4.0/legalcode

Attribution: **All emojis designed by OpenMoji - the open-source emoji and icon project. License: CC BY-SA 4.0.**

Chalk vendors the SVG artwork and builds project-specific manifests, search indexes, embedding indexes, and runtime references around it. Those indexes do not remove the attribution or ShareAlike obligations attached to the OpenMoji artwork. If you distribute adapted OpenMoji artwork, identify the changes and distribute the adaptation under CC BY-SA 4.0 as required by that license.

## Fonts

The font files in `assets/fonts/` retain the licenses and copyright notices embedded by their authors.

| File                          | Font and author                                                        | License                   |
| ----------------------------- | ---------------------------------------------------------------------- | ------------------------- |
| `Chewy-Regular.ttf`           | Chewy; Font Diner, Inc. DBA Sideshow; design credited to Squid         | Apache License 2.0        |
| `ComicNeue-Bold.ttf`          | Comic Neue; Craig Rozynski and the Comic Neue Project Authors          | SIL Open Font License 1.1 |
| `Itim-Regular.ttf`            | Itim; Cadson Demak, Pablo Impallari, and designer Suppakit Chalermlarp | SIL Open Font License 1.1 |
| `PatrickHand-Regular.ttf`     | Patrick Hand; Patrick Wagesreiter                                      | SIL Open Font License 1.1 |
| `PermanentMarker-Regular.ttf` | Permanent Marker; Font Diner, Inc.                                     | Apache License 2.0        |

License references:

- Apache License 2.0: https://www.apache.org/licenses/LICENSE-2.0
- SIL Open Font License 1.1: https://openfontlicense.org/open-font-license-official-text/

The font names and copyright statements above come from the metadata embedded in the checked-in TTF files. No font license is replaced by Chalk's MIT license.

## Generated house illustration library

The SVG files under `assets/generated/icon-library/` are project-specific illustrations generated and curated for Chalk rather than copied from OpenMoji. They are visually and operationally separate from the OpenMoji fallback directory. Their generation remains subject to the terms of the model provider used to create them.

## JavaScript dependencies

Chalk also incorporates the open-source packages declared in `package.json` and resolved in `package-lock.json`. Each package retains its own license and copyright notices in its distributed package metadata. Chalk's MIT license applies only to Chalk's original source and does not relicense those dependencies.
