# Changelog

Notable changes, newest first. Entries are written by `npm run release` from Conventional Commits (RELEASING.md).

## [0.1.28] - 2027-01-02

### Added

- **slack:** add the operator command deleting an organization (#46)

## [0.1.27] - 2027-01-01

### Fixed

- **contract:** pin the suite contract 0.48.0 (#45)

## [0.1.26] - 2026-12-31

### Fixed

- **contract:** pin the suite contract 0.47.0 (#44)

## [0.1.25] - 2026-12-25

### Added

- **organizations:** name the organization in events and questions (#43)

## [0.1.24] - 2026-12-24

### Fixed

- **model:** scope the gateway credential to one organization (#42)

## [0.1.23] - 2026-12-23

### Added

- **oauth:** send the admin back to the console after Slack (#40)

## [0.1.22] - 2026-12-23

### Added

- **slack:** limit DI Decision and DI Definition actions to one org (#39)

## [0.1.21] - 2026-12-23

### Added

- **pdi:** deliver DI Decision messages to the named organization (#38)

## [0.1.20] - 2026-12-23

### Added

- **slack:** connect a Slack workspace from the suite console (#37)

## [0.1.19] - 2026-12-23

### Added

- **slack:** serve each Slack workspace with its own bot token (#36)

## [0.1.18] - 2026-12-23

### Added

- **settings:** keep settings and the model per organization (#35)

## [0.1.17] - 2026-12-18

### Added

- **model:** use the organization's model gateway (#33)

## [0.1.16] - 2026-12-15

### Added

- **slack:** link a saved decision back in its thread (#32)

## [0.1.15] - 2026-12-13

### Fixed

- **contract:** pin the suite contract 0.38.0 (#31)

## [0.1.14] - 2026-12-08

### Added

- **settings:** let the suite console set the notification rules (#30)

## [0.1.13] - 2026-12-07

### Added

- **slack:** summarize a long thread from its first and newest messages (#29)

## [0.1.12] - 2026-12-07

### Added

- **contract:** pin the suite contract 0.34.0 (#28)

## [0.1.11] - 2026-12-07

### Fixed

- give a long thread's reply the messages just before it (#27)

## [0.1.10] - 2026-12-07

### Added

- judge a thread reply with its thread for suggestions (#26)

## [0.1.9] - 2026-12-07

### Fixed

- keep delivery marks in a shared state directory (#25)

## [0.1.8] - 2026-12-07

### Added

- send waiting messages to the deciders pdi names (N1) (#24)

## [0.1.7] - 2026-12-06

### Added

- show service owners and the informed level in the digest (#23)

## [0.1.6] - 2026-12-06

### Fixed

- **slack:** stop Slack text from faking the prompt's tags (#22)

## [0.1.5] - 2026-12-06

### Added

- **slack:** add the Summarize thread shortcut (#21)

## [0.1.4] - 2026-12-06

### Added

- **slack:** suggest saving a decision stated in a watched channel (#20)

## [0.1.3] - 2026-12-06

### Added

- **slack:** suggest reporting a problem seen in watched channels (#19)

## [0.1.2] - 2026-12-06

### Added

- **slack:** add the Report a problem shortcut for DI Decision (#18)

## [0.1.1] - 2026-12-01

### Added

- **connections:** report the Slack connection to the admin console (#17)

## [0.1.0] - 2026-11-30

### Added

- the first versioned release: the Slack app of the suite (`/di-question` to DI Definition, waiting gates from pdi,
  people found through di-identity); releases, a CHANGELOG and version-tagged images from now on
