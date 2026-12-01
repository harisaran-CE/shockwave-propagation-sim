'use strict';

const assert = require('node:assert/strict');
const Sim = require('../browser_app/flowline-sim.js');

const seeds = [41, 42, 43, 44, 45];
const BEFORE_HALT_SECONDS = 30;
const AFTER_HALT_SECONDS = 90;
const WORLD = (seed) => ({
  scenario: 'normal',
  closedLane: null,
  barrierPositionM: 320,
  speedLimitKmh: 100,
  seed,
  arrivalRatePerMin: 28,
  variationPct: 25,
  incidentRate: 1.25,
  wreckClearanceS: 30,
  risk: { speed: 0.35, density: 0.25, conflict: 0.25, crash: 0.15 }
});

function stepFor(world, sim, seconds, onStep = () => {}) {
  for (let i = 0; i < Math.round(seconds / Sim.STEP); i += 1) {
    Sim.step(world, sim);
    onStep();
  }
}

function assertNoOverlap(sim, seed) {
  for (let i = 0; i < sim.vehicles.length; i += 1) {
    const a = sim.vehicles[i];
    const aYaw = Math.abs(a.yawOffsetRad || 0);
    const aX = (Math.cos(aYaw) * a.length + Math.sin(aYaw) * a.width) / 2;
    const aZ = (Math.sin(aYaw) * a.length + Math.cos(aYaw) * a.width) / 2;
    for (let j = i + 1; j < sim.vehicles.length; j += 1) {
      const b = sim.vehicles[j];
      const bYaw = Math.abs(b.yawOffsetRad || 0);
      const bX = (Math.cos(bYaw) * b.length + Math.sin(bYaw) * b.width) / 2;
      const bZ = (Math.sin(bYaw) * b.length + Math.cos(bYaw) * b.width) / 2;
      const overlapX = aX + bX - Math.abs(a.position - b.position);
      const overlapZ = aZ + bZ - Math.abs(a.lateralPositionM - b.lateralPositionM);
      assert.ok(!(overlapX > 1e-4 && overlapZ > 1e-4),
        `seed ${seed} time ${sim.time}: vehicles ${a.id} and ${b.id} remained overlapped (x=${overlapX.toFixed(4)}, z=${overlapZ.toFixed(4)}, centers=${a.position.toFixed(3)},${a.lateralPositionM.toFixed(3)} / ${b.position.toFixed(3)},${b.lateralPositionM.toFixed(3)}, sizes=${a.length.toFixed(3)}x${a.width.toFixed(3)} / ${b.length.toFixed(3)}x${b.width.toFixed(3)}, stopped=${a.requestedSpeedKmh===0},${b.requestedSpeedKmh===0})`);
    }
  }
}

let totalEvents = 0;
let positiveImpacts = 0;
let momentumChecks = 0;

for (const seed of seeds) {
  const world = WORLD(seed);
  const sim = Sim.createState(world);
  stepFor(world, sim, BEFORE_HALT_SECONDS);

  let stopped = sim.vehicles
    .filter((vehicle) => vehicle.lane === 0 && vehicle.position >= 180 && vehicle.position <= 250)
    .sort((a, b) => b.position - a.position)[0];
  if (!stopped) {
    stopped = Sim.createVehicle(sim.nextId++, 'bus', 0, 220, sim.random, world.speedLimitKmh);
    sim.vehicles.push(stopped);
  }
  stopped.requestedSpeedKmh = 0;
  stopped.speed = 0;

  const startingTime = sim.time;
  const startingOvertakes = sim.overtakes;
  const startingLaneChanges = sim.laneChanges;
  const startingCrashCount = sim.crashEvents.length;
  let shockwaveObserved = false;
  const wrecksToCheck = new Map();
  let wreckPresentBeforeClearance = false;
  let wreckRemovedAfterClearance = false;
  let checkedCrashEvents = startingCrashCount;

  stepFor(world, sim, AFTER_HALT_SECONDS, () => {
    for (const event of sim.crashEvents.slice(checkedCrashEvents)) {
      for (const id of [event.vehicleAId, event.vehicleBId]) {
        const vehicle = sim.vehicles.find((item) => item.id === id);
        assert.ok(vehicle?.isCrashed, `seed ${seed}: crash participant was not marked crashed`);
        assert.equal(vehicle.wheelDamage, true, `seed ${seed}: crash wheel damage was not recorded`);
        assert.ok(vehicle.crashStopDurationS >= 0.4 && vehicle.crashStopDurationS <= 1.2,
          `seed ${seed}: crash stopping duration was outside 0.4-1.2 s`);
      }
    }
    checkedCrashEvents = sim.crashEvents.length;

    for (const vehicle of sim.vehicles) {
      if (vehicle.isCrashed && vehicle.crashTime >= startingTime && !wrecksToCheck.has(vehicle.id)) {
        wrecksToCheck.set(vehicle.id, vehicle.crashTime);
      }
    }
    for (const [id, crashTime] of wrecksToCheck) {
      const age = sim.time - crashTime;
      if (age >= 29 && age < world.wreckClearanceS
        && sim.vehicles.some((vehicle) => vehicle.id === id && vehicle.isCrashed)) {
        wreckPresentBeforeClearance = true;
      }
      if (age >= world.wreckClearanceS + 0.05
        && !sim.vehicles.some((vehicle) => vehicle.id === id)) {
        wreckRemovedAfterClearance = true;
      }
    }

    for (const vehicle of sim.vehicles) {
      if (!vehicle.isCrashed && vehicle.position < stopped.position
        && vehicle.position > stopped.position - 100 && vehicle.acceleration < -1) {
        shockwaveObserved = true;
      }
    }
    assertNoOverlap(sim, seed);
  });

  const impacts = sim.crashEvents.slice(startingCrashCount).filter((event) => event.deltaVKmh > 0);
  assert.ok(sim.totalCrashes > startingCrashCount, `seed ${seed}: expected a natural crash`);
  assert.ok(impacts.length > 0, `seed ${seed}: expected a positive closing-speed impact`);
  assert.ok(impacts.every((event) => event.impulseNs > 0), `seed ${seed}: expected momentum impulse`);
  assert.ok(shockwaveObserved, `seed ${seed}: upstream braking shockwave was not observed`);
  assert.ok(sim.overtakes > startingOvertakes, `seed ${seed}: no overtaking around the incident`);
  assert.ok(sim.laneChanges > startingLaneChanges, `seed ${seed}: no post-stop lane changes`);
  assert.equal(sim.endReached, false, `seed ${seed}: simulation stopped from entrance spillback`);
  assert.ok(sim.time >= startingTime + AFTER_HALT_SECONDS - 0.1, `seed ${seed}: simulation stopped advancing`);
  assert.ok(wreckPresentBeforeClearance, `seed ${seed}: wreck did not persist for its clearance window`);
  assert.ok(wreckRemovedAfterClearance, `seed ${seed}: wreck did not clear after its clearance window`);

  const dynamicPair = impacts.find((event) => {
    if (event.vehicleAId === stopped.id || event.vehicleBId === stopped.id) return false;
    const a = sim.vehicles.find((vehicle) => vehicle.id === event.vehicleAId);
    const b = sim.vehicles.find((vehicle) => vehicle.id === event.vehicleBId);
    return a && b && a.requestedSpeedKmh !== 0 && b.requestedSpeedKmh !== 0;
  }) || impacts.find((event) => event.vehicleAId !== stopped.id && event.vehicleBId !== stopped.id);
  if (dynamicPair) {
    const n = dynamicPair.contactNormal;
    const before = dynamicPair.preImpactVelocityA.x * n.x + dynamicPair.preImpactVelocityA.z * n.z;
    const beforeB = dynamicPair.preImpactVelocityB.x * n.x + dynamicPair.preImpactVelocityB.z * n.z;
    const after = dynamicPair.postImpactVelocityA.x * n.x + dynamicPair.postImpactVelocityA.z * n.z;
    const afterB = dynamicPair.postImpactVelocityB.x * n.x + dynamicPair.postImpactVelocityB.z * n.z;
    const momentumBefore = dynamicPair.massKgA * before + dynamicPair.massKgB * beforeB;
    const momentumAfter = dynamicPair.massKgA * after + dynamicPair.massKgB * afterB;
    assert.ok(Math.abs(momentumBefore - momentumAfter) < 0.02,
      `seed ${seed}: normal-axis momentum changed ${momentumBefore.toFixed(4)} -> ${momentumAfter.toFixed(4)} for ${dynamicPair.vehicleAId}/${dynamicPair.vehicleBId}, n=${JSON.stringify(n)}, impulse=${dynamicPair.impulseNs}, masses=${dynamicPair.massKgA}/${dynamicPair.massKgB}, v=${JSON.stringify([dynamicPair.preImpactVelocityA, dynamicPair.preImpactVelocityB, dynamicPair.postImpactVelocityA, dynamicPair.postImpactVelocityB])}`);
    momentumChecks += 1;
  }

  totalEvents += sim.totalCrashes;
  positiveImpacts += impacts.length;
  console.log(`seed ${seed}: ${sim.totalCrashes} crashes, ${impacts.length} positive impacts, ${sim.overtakes - startingOvertakes} incident-period overtakes, simulation time ${sim.time}s`);
}

assert.ok(momentumChecks > 0, 'no moving-pair momentum transfer was checked');
console.log(`PASS: ${totalEvents} crash events, ${positiveImpacts} positive impacts, ${momentumChecks} momentum checks across seeds 41-45.`);
