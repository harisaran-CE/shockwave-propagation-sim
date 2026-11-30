# Repository guidance

## Browser traffic model is protected by regression tests

- `browser_app/flowline-sim.js` is the authoritative microscopic traffic model. It owns vehicle state, fixed-step motion, following, collision clearance, lane and sublane changes, and metrics.
- `browser_app/microscopic.js` is the browser UI and adapter. It reads model state and sends user actions to the model; do not duplicate traffic physics there.
- `browser_app/flowline-3d.js` is a read-only renderer. It must not change traffic state or model rules.
- The Python desktop traffic models are separate and are not substitutes for the browser model.

### Halt and overtake contract

- A manual halt is `requestedSpeedKmh === 0`. The halted vehicle stays at its position with its normal length and width; it is an immovable physical vehicle, not a special barrier type.
- Following vehicles may pass using the existing lane and sublane proposal logic. A move must preserve physical rectangle clearance along the full lateral path. Do not add halt-only bypass, teleportation, or obstacle-specific behavior.
- Keep a lateral move active while it is progressing. Cancel it only after the lateral movement itself stalls; time spent stopped is not evidence that the move stalled.
- Do not change these rules without an explicit request. Before changing them, run `node tests/flowline-halt-regression.js` and keep all cases passing. Add any new failure scenario to that regression before adjusting the model.
