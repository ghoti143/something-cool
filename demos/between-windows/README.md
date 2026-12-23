# Between windows

One particle scene, shared by every browser window you open. Each window holds a glowing orb, and
streams of particles flow between the orbs across your desktop. Drag the windows around and the
streams follow, lining up across the gaps as if the windows were holes cut in one sheet.

![Two windows side by side, with a stream of particles crossing from one to the other](docs/hero.jpg)

**Run it:** open `index.html`, then press **Open another window** (or open the same address in a
second window yourself) and pull the two apart. Three or more work too. With a single window, a
stream follows your pointer instead.

`H` hides the interface.

## How it works

- **The scene lives in screen coordinates,** not window coordinates. Each window asks the browser
  where it sits on the screen and draws only the part of the scene behind its own glass.
- **Nothing is simulated.** Every particle's position is a pure function of the time and of where the
  windows are (`src/world.js`). Each window reads the same clock and computes the same answer, so the
  picture agrees everywhere without the windows ever sending each other a particle.
- **Windows only tell each other where they are,** a few numbers when they move, over
  `BroadcastChannel` and `localStorage`. A window that closes says goodbye; one that goes quiet is forgotten.

## Limits

- All windows must be the same browser on the same computer, and open on the same address.
- It can't work inside sandboxed embeds that block new windows and shared storage; there you get the
  single-window version.
- Browsers report window positions slightly differently, so streams can be a few pixels off at the
  seams, more if a developer-tools panel is docked in the window.

`npm test` (from the repo root) checks that the world really is a pure function (the same in every
window, and moving rigidly when the windows move), and that windows join and leave correctly.

## Code

| File | Holds |
| --- | --- |
| `src/world.js` | The scene: orbs, streams, and who is present |
| `src/main.js` | Measuring this window, talking to the others, drawing |

URL options: `at=x,y` (pretend the window is at that screen position), `hue` (radians) and `bare`.
