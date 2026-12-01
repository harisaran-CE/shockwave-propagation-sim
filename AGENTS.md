# Repository guidance

## Browser traffic model ownership

- `browser_app/flowline-sim.js` is the authoritative microscopic traffic model. It owns vehicle state, fixed-step motion, following, collision clearance, lane and sublane changes, and metrics.
- `browser_app/microscopic.js` is the browser UI and adapter. It reads model state and sends user actions to the model; do not duplicate traffic physics there.
- `browser_app/flowline-3d.js` is a read-only renderer. It must not change traffic state or model rules.
- The Python desktop traffic models are separate and are not substitutes for the browser model.

### Lane-change contract

- Keep a lateral move active while it is progressing. Cancel it only after the lateral movement itself stalls; time spent stopped is not evidence that the move stalled.
- Every lane and sublane move must preserve physical rectangle clearance along the full lateral path.

