(() => {
  'use strict';

  // Pure individual-vehicle model for Flowline. Nothing in this file touches
  // the DOM. Road-scenario settings arrive as an explicit `world` object:
  //   { scenario: 'busy'|'partial'|'closure', closedLane: 0|1|null,
  //     barrierPositionM: number, speedLimitKmh: number,
  //     incidentRate/distractionScale: multiplier (default 1), wreckClearanceS (default 30) }
  // Changing a field on `world` changes the model; there is no hidden state.

  const ROAD_LENGTH = 500;
  const LANE_WIDTH_M = 4;
  const LATERAL_CLEARANCE_M = 0.15;
  const GEOMETRY_EPSILON_M = 1e-6;
  const SUBLANE_COUNT = 4;
  const SIM_CONFIG = Object.freeze({
    SIM_DT: 0.025,
    MAX_FRAME_DELTA: 0.1,
    MAX_STEPS_PER_FRAME: 10
  });
  const STEP = SIM_CONFIG.SIM_DT;
  const DEFAULT_INCIDENT_RATE = 1;
  const DEFAULT_WRECK_CLEARANCE_S = 30;
  const ENTRY_SPILLBACK_DURATION = 3;
  const LANE_CHANGE_DURATION = 2.4;
  const MIN_LANE_GAIN = 0.9;
  const MIN_PASSING_CLOSING_SPEED = 1.2;
  const PASSING_LOOKAHEAD = 8;
  const RETURN_LANE_DELAY = 2.5;
  const SAFE_FOLLOWER_DECELERATION = 3.0;
  const COOLDOWN_STEPS = 80;
  const CLOSURE_LOOKAHEAD = 8;
  const CLOSURE_MIN_LOOKAHEAD = 220;
  const CLOSURE_MERGE_ZONE_MIN = 60;
  const CLOSURE_MERGE_ZONE_MAX = 110;
  const SPEED_TARGET_OPTIONS_KMH = [0, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120];
  const SPEED_TARGET_MAX_KMH = 120;
  const SPEED_TARGET_CONGESTION_MARGIN_KMH = 15;
  const SPEED_TARGET_SOFT_LIMIT_MARGIN_KMH = 15;
  const ARRIVAL_MIX = [
    ['car', 0.45], ['motorcycle', 0.24], ['rickshaw', 0.13], ['bus', 0.08], ['truck', 0.10]
  ];
  const VEHICLE_MASS_KG = Object.freeze({ motorcycle: 180, rickshaw: 420, car: 1350, bus: 12000, truck: 16000 });

  const profiles = {
    car: {
      label: 'car', color: '#80c4a4', length: [4, 4.8], width: [1.65, 1.9],
      desired: [10, 13.8], acceleration: [2.6, 3.6], deceleration: [2.5, 4.5],
      gap: [1.5, 3], headway: [0.9, 2], reaction: [0.5, 1.4]
    },
    motorcycle: {
      label: 'motorcycle', color: '#e6bb72', length: [1.8, 2.3], width: [0.65, 0.9],
      desired: [10.5, 13.8], acceleration: [2.6, 3.6], deceleration: [2.5, 4.5],
      gap: [0.8, 1.8], headway: [0.7, 1.6], reaction: [0.4, 1.2]
    },
    rickshaw: {
      label: 'auto-rickshaw', color: '#d8a951', length: [2.5, 3.5], width: [1.35, 1.8],
      desired: [8.5, 11.5], acceleration: [1.6, 2.2], deceleration: [2, 3.5],
      gap: [1.2, 2.5], headway: [1, 2.2], reaction: [0.6, 1.6]
    },
    bus: {
      label: 'bus', color: '#7cabc0', length: [9, 12], width: [2.35, 2.6],
      desired: [7.5, 10.5], acceleration: [1.1, 1.5], deceleration: [1.5, 2.8],
      gap: [2, 4], headway: [1.5, 2.8], reaction: [0.8, 1.8]
    },
    truck: {
      label: 'truck', color: '#ac9d89', length: [7, 12], width: [2.3, 2.6],
      desired: [7.5, 10.5], acceleration: [1.1, 1.5], deceleration: [1.5, 2.8],
      gap: [2, 4], headway: [1.5, 2.8], reaction: [0.8, 1.8]
    }
  };

  const initialFleet = [
    ['motorcycle', 0, 28], ['car', 0, 80], ['car', 0, 132], ['bus', 0, 184],
    ['rickshaw', 0, 236], ['truck', 0, 288],
    ['car', 1, 54], ['truck', 1, 106], ['car', 1, 200], ['motorcycle', 1, 252]
  ];

  function seededRandom(seed) {
    let value = seed >>> 0 || 1;
    return () => {
      value ^= value << 13;
      value ^= value >>> 17;
      value ^= value << 5;
      value >>>= 0;
      return value / 0x100000000;
    };
  }

  function sample(random, range) {
    return range[0] + random() * (range[1] - range[0]);
  }

  function requestedSpeed(vehicle) {
    const classLimit = (vehicle.classMaxSpeedKmh ?? SPEED_TARGET_MAX_KMH) / 3.6;
    return Math.min(classLimit, vehicle.requestedSpeedKmh === null
      ? vehicle.desiredSpeed : vehicle.requestedSpeedKmh / 3.6);
  }

  function isHaltRequested(vehicle) {
    return !!vehicle && vehicle.kind !== 'barrier' && vehicle.requestedSpeedKmh === 0;
  }

  function lateralFootprintWidth(vehicle) {
    if (!vehicle?.isCrashed) return vehicle?.width ?? 0;
    const yaw = Math.abs(vehicle.yawOffsetRad || 0);
    return Math.abs(Math.cos(yaw)) * vehicle.width + Math.abs(Math.sin(yaw)) * vehicle.length;
  }

  function longitudinalFootprintLength(vehicle) {
    if (!vehicle?.isCrashed) return vehicle?.length ?? 0;
    const yaw = Math.abs(vehicle.yawOffsetRad || 0);
    return Math.abs(Math.cos(yaw)) * vehicle.length + Math.abs(Math.sin(yaw)) * vehicle.width;
  }

  function barrierBlocksLane(world, lane) {
    return world.scenario === 'closure'
      || (world.scenario === 'partial' && lane === world.closedLane);
  }

  function barrierLeader(world, lane, position) {
    if (!barrierBlocksLane(world, lane) || world.barrierPositionM <= position) return null;
    return {
      id: -1 - lane,
      lane,
      position: world.barrierPositionM,
      speed: 0,
      length: 0,
      kind: 'barrier'
    };
  }

  function laneOpenFor(world, vehicle, lane) {
    return !barrierBlocksLane(world, lane)
      || vehicle.position + vehicle.length / 2 + vehicle.speed * LANE_CHANGE_DURATION
        + vehicle.minimumGap < world.barrierPositionM;
  }

  function occupiedLanes(vehicle, lateralPositionM = vehicle.lateralPositionM) {
    const halfWidth = lateralFootprintWidth(vehicle) / 2;
    const firstLane = Math.max(0, Math.floor(
      (lateralPositionM - halfWidth + LANE_WIDTH_M / 2) / LANE_WIDTH_M
    ));
    const lastLane = Math.min(1, Math.floor(
      (lateralPositionM + halfWidth + LANE_WIDTH_M / 2 - 1e-6) / LANE_WIDTH_M
    ));
    return Array.from({ length: Math.max(1, lastLane - firstLane + 1) },
      (_, index) => firstLane + index);
  }

  function laneNeighbors(
    world, vehicles, lane, position, exceptId, lateralPositionM = null, subjectWidth = null,
    ignoredId = null
  ) {
    let leader = null;
    let follower = null;
    const subject = vehicles.find((vehicle) => vehicle.id === exceptId);
    const subjectLateral = lateralPositionM
      ?? subject?.lateralPositionM
      ?? lane * LANE_WIDTH_M;
    const width = subjectWidth ?? subject?.width ?? profiles.car.width[0];
    for (const other of vehicles) {
      if (other.id === exceptId) continue;
      if (other.id === ignoredId && !isHaltRequested(other)) continue;
      const subjectWidth = subject ? lateralFootprintWidth(subject) : width;
      const lateralGap = Math.abs(other.lateralPositionM - subjectLateral)
        - (lateralFootprintWidth(other) + subjectWidth) / 2;
      if (lateralGap >= LATERAL_CLEARANCE_M - GEOMETRY_EPSILON_M) continue;
      const isAhead = other.position > position
        || (other.position === position && other.id < exceptId);
      if (isAhead && (!leader || other.position < leader.position)) leader = other;
      if (!isAhead && (!follower || other.position > follower.position)) follower = other;
    }
    const barrier = barrierLeader(world, lane, position);
    if (barrier && (!leader || barrier.position < leader.position)) leader = barrier;
    return { leader, follower };
  }

  function vehicleLeader(world, vehicles, vehicle) {
    return laneNeighbors(world, vehicles, vehicle.lane, vehicle.position, vehicle.id).leader;
  }

  function safeSpeedFor(world, vehicles, vehicle) {
    const leader = vehicleLeader(world, vehicles, vehicle);
    const unconstrainedCeiling = SPEED_TARGET_MAX_KMH;
    if (!leader) return unconstrainedCeiling;
    const gap = Math.max(0, leader.position - leader.length / 2
      - vehicle.position - vehicle.length / 2);
    if (leader.kind === 'barrier') {
      const available = Math.max(0, gap - vehicle.minimumGap);
      const responseTime = vehicle.headway + vehicle.reaction;
      const discriminant = responseTime ** 2 + 2 * available / vehicle.deceleration;
      return Math.max(0, Math.min(unconstrainedCeiling,
        (-responseTime + Math.sqrt(discriminant)) * vehicle.deceleration * 3.6
          + SPEED_TARGET_CONGESTION_MARGIN_KMH));
    }
    return Math.max(0, Math.min(unconstrainedCeiling,
      (leader.speed + Math.max(0, gap - vehicle.minimumGap)
        / Math.max(0.5, vehicle.headway)) * 3.6 + SPEED_TARGET_CONGESTION_MARGIN_KMH));
  }

  function createVehicle(id, kind, lane, position, random, speedLimitKmh) {
    const profile = profiles[kind];
    const length = sample(random, profile.length);
    const width = sample(random, profile.width);
    const provisional = { lane, width };
    const lateralTracks = lateralTrackPositions(provisional, lane);
    const lateralPositionM = lateralTracks[Math.floor(random() * lateralTracks.length)];
    const aggressiveEligible = kind === 'car' || kind === 'motorcycle';
    const band = random();
    const aggressiveness = !aggressiveEligible || band < 0.2
      ? sample(random, [0.05, 0.29])
      : band < 0.7 ? sample(random, [0.3, 0.7]) : sample(random, [0.71, 1]);
    const speedRatio = aggressiveness > 0.7
      ? sample(random, [0.98, 1.06])
      : aggressiveness >= 0.3 && aggressiveEligible
        ? sample(random, [0.88, 0.98])
        : sample(random, [0.75, 0.88]);
    const classMaxSpeedKmh = ({ car: 130, motorcycle: 130, bus: 100, truck: 85, rickshaw: 65 })[kind];
    const desiredSpeed = Math.min(classMaxSpeedKmh, speedLimitKmh * speedRatio) / 3.6;
    const deceleration = sample(random, profile.deceleration);
    const headway = 1.9 - aggressiveness * 1.05;
    const reactionDelayS = 1.15 - aggressiveness * 0.65;
    return {
      id, kind, lane, position, speed: desiredSpeed * (0.82 + random() * 0.16),
      length, width,
      massKg: VEHICLE_MASS_KG[kind],
      desiredSpeed, classMaxSpeedKmh, speedLimitMps: speedLimitKmh / 3.6,
      speedRatio, aggressiveness,
      accelerationLimit: sample(random, profile.acceleration),
      deceleration, maxDecel: deceleration, minimumGap: sample(random, profile.gap),
      headway, reaction: reactionDelayS, reactionDelayS,
      lookAheadM: sample(random, [80, 140]),
      planningHorizonM: sample(random, [60, 115]),
      comfortDecel: sample(random, [1.8, 2.8]),
      cooldown: 0, returnLane: null, passingTargetId: null, passedTarget: false,
      passedTargetTime: null,
      waitingForMerge: false,
      lateralChangeDuration: sample(random, [1.8, 3.0]),
      returnLateralPositionM: null,
      laneChangeFrom: null, laneChangeElapsed: 0, previousLaneChangeElapsed: 0,
      lateralPositionM, previousLateralPositionM: lateralPositionM, lateralSpeedMps: 0,
      lateralChangeFromM: null, lateralChangeTargetM: null,
      lateralChangeElapsed: 0, previousLateralChangeElapsed: 0,
      physicalPullout: false,
      lateralStallSteps: 0,
      stuckSteps: 0,
      lastLateralFromM: null, lastLateralTargetM: null, lastLateralCompletedTime: -Infinity,
      previousPosition: position, acceleration: 0, requestedSpeedKmh: null,
      turnSignal: 0, steeringIntent: 0, steeringTargetLane: lane,
      isCrashed: false, crashTime: null, crashSeverity: null, yawOffsetRad: 0,
      wheelDamage: false, crashStopUntil: null, impactLateralSpeedMps: 0
    };
  }

  function lateralBounds(vehicle, lane = vehicle.lane) {
    const laneCenter = lane * LANE_WIDTH_M;
    const edgeClearance = LATERAL_CLEARANCE_M / 2;
    return {
      min: laneCenter - LANE_WIDTH_M / 2 + vehicle.width / 2 + edgeClearance,
      max: laneCenter + LANE_WIDTH_M / 2 - vehicle.width / 2 - edgeClearance
    };
  }

  function freeLateralIntervals(world, vehicles, vehicle, lane, targetPos) {
    const { min, max } = lateralBounds(vehicle, lane);
    const margin = vehicle.width / 2 + LATERAL_CLEARANCE_M / 2;
    const obstacles = [];
    for (const other of vehicles) {
      if (other.id === vehicle.id) continue;
      const longGap = Math.abs((other.position ?? 0) - targetPos) - (longitudinalFootprintLength(other) + vehicle.length) / 2;
      if (longGap > 0.5) continue;
      const oLat = other.lateralPositionM ?? (other.lane * LANE_WIDTH_M);
      const oHalf = lateralFootprintWidth(other) / 2 + margin;
      obstacles.push([oLat - oHalf, oLat + oHalf, isHaltRequested(other)]);
    }
    // also treat lane edges
    obstacles.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const iv of obstacles) {
      if (!merged.length || iv[0] > merged[merged.length - 1][1] + 0.01) merged.push(iv.slice());
      else merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], iv[1]);
    }
    const free = [];
    let cursor = min;
    for (const iv of merged) {
      if (iv[0] > cursor + 0.05) free.push([cursor, Math.min(max, iv[0])]);
      cursor = Math.max(cursor, iv[1]);
      if (cursor >= max) break;
    }
    if (cursor < max - 0.05) free.push([cursor, max]);
    return free.filter(f => f[1] - f[0] >= 0.05);
  }

  function gapCandidates(world, vehicles, vehicle, lane) {
    const intervals = freeLateralIntervals(world, vehicles, vehicle, lane, vehicle.position);
    const out = [];
    for (const [lo, hi] of intervals) {
      out.push(lo, hi, (lo + hi) / 2);
      for (let p = Math.ceil(lo / 0.2) * 0.2; p <= hi + 0.001; p += 0.2) out.push(p);
    }
    return out;
  }

  function lateralTrackPositions(vehicle, lane = vehicle.lane, vehicles = null, world = null) {
    const { min, max } = lateralBounds(vehicle, lane);
    const laneCenter = lane * LANE_WIDTH_M;
    const positions = Array.from({ length: SUBLANE_COUNT }, (_, index) => {
      const offset = ((index + 0.5) / SUBLANE_COUNT - 0.5) * LANE_WIDTH_M;
      return Math.max(min, Math.min(max, laneCenter + offset));
    });
    if (vehicles && vehicle.speed < 1.0) {
      for (const p of gapCandidates(world, vehicles, vehicle, lane)) positions.push(Math.max(min, Math.min(max, p)));
    }
    return positions.filter((position, index, values) =>
      values.findIndex((other) => Math.abs(other - position) < 0.05) === index
    ).sort((a, b) => a - b);
  }

  function lateralPathIsClear(
    world, vehicles, vehicle, targetLane, targetLateralPositionM,
    duration = LANE_CHANGE_DURATION, passingTargetId = null, physicalOnly = false
  ) {
    const startLateralPositionM = vehicle.lateralPositionM;
    const dist = Math.abs(targetLateralPositionM - startLateralPositionM);
    const stoppedPullout = vehicle.speed < 0.5;
    const effectiveDuration = stoppedPullout ? Math.max(duration, dist / 1.0) : duration;
    const sampleCount = Math.max(12, Math.ceil(effectiveDuration / 0.05));
    for (let sampleIndex = 0; sampleIndex <= sampleCount; sampleIndex += 1) {
      const progress = sampleIndex / sampleCount;
      const elapsed = progress * effectiveDuration;
      const eased = progress * progress * (3 - 2 * progress);
      const lateralPosition = startLateralPositionM
        + (targetLateralPositionM - startLateralPositionM) * eased;
      if (lateralPosition - lateralFootprintWidth(vehicle) / 2 < -LANE_WIDTH_M / 2
        || lateralPosition + lateralFootprintWidth(vehicle) / 2 > 1.5 * LANE_WIDTH_M) return false;
      const longitudinalPosition = vehicle.position + (stoppedPullout ? 0 : vehicle.speed * elapsed);
      for (const other of vehicles) {
        if (other.id === vehicle.id) continue;
        const otherLongitudinalPosition = other.position + ((stoppedPullout && (other.speed || 0) < 0.5) ? 0 : other.speed * elapsed);
        const lateralGap = Math.abs(other.lateralPositionM - lateralPosition)
          - (lateralFootprintWidth(other) + vehicle.width) / 2;
        const longitudinalGap = Math.abs(otherLongitudinalPosition - longitudinalPosition)
          - (longitudinalFootprintLength(other) + vehicle.length) / 2;
        const clearance = physicalOnly ? -GEOMETRY_EPSILON_M
          : LATERAL_CLEARANCE_M - GEOMETRY_EPSILON_M;
        if (lateralGap < clearance && longitudinalGap < clearance) {
          return false;
        }
      }
      if (occupiedLanes({ width: vehicle.width, lane: targetLane }, lateralPosition)
        .some((lane) => barrierBlocksLane(world, lane)
          && longitudinalPosition + vehicle.length / 2 >= world.barrierPositionM)) {
        return false;
      }
    }
    return true;
  }

  function idm(vehicle, leader) {
    const speed = Math.max(0, vehicle.speed);
    const desiredSpeed = Math.max(0.1, requestedSpeed(vehicle));
    const freeRoad = 1 - (speed / desiredSpeed) ** 4;
    if (!leader) return vehicle.accelerationLimit * freeRoad;
    const gap = leader.position - leader.length / 2 - vehicle.position - vehicle.length / 2;
    if (gap <= 0) return -vehicle.deceleration;
    const closing = speed - Math.max(0, leader.speed);
    const interactionDistance = vehicle.minimumGap + Math.max(
      0,
      speed * vehicle.headway
        + speed * closing / (2 * Math.sqrt(vehicle.accelerationLimit * vehicle.deceleration))
    );
    if (leader.kind === 'barrier') {
      const comfortableStopDistance = vehicle.minimumGap
        + speed * (vehicle.headway + vehicle.reaction)
        + speed ** 2 / (2 * vehicle.deceleration);
      if (gap > comfortableStopDistance + 40) return vehicle.accelerationLimit * freeRoad;
    }
    return Math.max(
      -vehicle.deceleration,
      Math.min(vehicle.accelerationLimit, vehicle.accelerationLimit * (freeRoad - (interactionDistance / gap) ** 2))
    );
  }

  function capturePerception(state) {
    state.perceptionHistory ??= [];
    state.perceptionHistory.push({
      time: state.time,
      vehicles: new Map(state.vehicles.map((vehicle) => [vehicle.id, {
        position: vehicle.position,
        speed: vehicle.speed,
        lateralPositionM: vehicle.lateralPositionM
      }]))
    });
    // 256 fixed steps retain more than the configured maximum 4x distraction delay.
    while (state.perceptionHistory.length > 256) state.perceptionHistory.shift();
  }

  function perceivedStates(state, reactionDelayS) {
    const targetTime = Math.max(0, state.time - reactionDelayS);
    for (let i = state.perceptionHistory.length - 1; i >= 0; i -= 1) {
      const snapshot = state.perceptionHistory[i];
      if (snapshot.time > targetTime) continue;
      return snapshot.vehicles;
    }
    return null;
  }

  function perceptionDelayS(world, vehicle) {
    const scale = Number(world.distractionScale ?? world.incidentRate ?? DEFAULT_INCIDENT_RATE);
    return vehicle.reactionDelayS * Math.max(0.25, Math.min(4, Number.isFinite(scale) ? scale : 1));
  }

  function humanFollowingAcceleration(world, state, vehicle) {
    if (vehicle.isCrashed) {
      if (Math.abs(vehicle.speed) <= 0.05) return 0;
      const remaining = Math.max(STEP, (vehicle.crashStopUntil ?? state.time) - state.time);
      return -vehicle.speed / remaining;
    }
    const perceived = perceivedStates(state, perceptionDelayS(world, vehicle));
    const self = perceived?.get(vehicle.id) ?? vehicle;
    const acceleration = vehicle.accelerationLimit * (1 - (vehicle.speed / Math.max(0.1, requestedSpeed(vehicle))) ** 4);
    let result = acceleration;
    const candidates = [];
    for (const leader of state.vehicles) {
      if (leader.id === vehicle.id) continue;
      const physicalLateralGap = Math.abs(leader.lateralPositionM - vehicle.lateralPositionM)
        - (lateralFootprintWidth(vehicle) + lateralFootprintWidth(leader)) / 2;
      if (physicalLateralGap >= LATERAL_CLEARANCE_M - GEOMETRY_EPSILON_M) continue;
      const leaderState = perceived?.get(leader.id) ?? leader;
      const lateralGap = Math.abs(leaderState.lateralPositionM - self.lateralPositionM)
        - (lateralFootprintWidth(vehicle) + lateralFootprintWidth(leader)) / 2;
      const leaderLength = longitudinalFootprintLength(leader);
      const gap = leaderState.position - leaderLength / 2 - self.position - vehicle.length / 2;
      if (lateralGap < LATERAL_CLEARANCE_M && gap > 0 && gap <= vehicle.lookAheadM) {
        candidates.push({ leader: { ...leader, length: leaderLength }, state: leaderState, gap });
      }
    }
    const barrier = barrierLeader(world, vehicle.lane, self.position);
    if (barrier) {
      const gap = barrier.position - vehicle.length / 2 - self.position;
      if (gap > 0 && gap <= vehicle.lookAheadM) candidates.push({ leader: barrier, state: barrier, gap });
    }
    candidates.sort((a, b) => a.gap - b.gap);
    for (const item of candidates.slice(0, 3)) {
      const perceivedSelf = { ...vehicle, position: self.position, speed: self.speed };
      const perceivedLeader = { ...item.leader, position: item.state.position, speed: item.state.speed };
      result = Math.min(result, idm(perceivedSelf, perceivedLeader));
      const closing = Math.max(0, self.speed - item.state.speed);
      if (closing > 0.2) {
        const requiredDecel = (self.speed ** 2 - item.state.speed ** 2) / (2 * Math.max(1, item.gap));
        result = Math.min(result, -Math.min(vehicle.comfortDecel, Math.max(0, requiredDecel)));
      }
    }
    if (vehicle.turnSignal !== 0 && vehicle.steeringTargetLane !== vehicle.lane) {
      const targetLateral = vehicle.steeringTargetLane * LANE_WIDTH_M;
      const { leader } = laneNeighbors(world, state.vehicles, vehicle.steeringTargetLane,
        vehicle.position, vehicle.id, targetLateral);
      if (leader && leader.kind !== 'barrier') {
        const gap = leader.position - leader.length / 2 - vehicle.position - vehicle.length / 2;
        const slotSpeed = leader.speed + Math.max(0, gap - vehicle.minimumGap)
          / Math.max(0.8, vehicle.headway + vehicle.reactionDelayS);
        const slotAdjustment = Math.max(-0.4, Math.min(0.4, (slotSpeed - vehicle.speed) * 0.15));
        result = Math.max(-vehicle.deceleration,
          Math.min(vehicle.accelerationLimit, result + slotAdjustment));
      }
    }
    return result;
  }

  function safeGaps(
    vehicle, leader, follower, maxFollowerDeceleration = SAFE_FOLLOWER_DECELERATION,
    ignoredLeaderId = null
  ) {
    if (leader && leader.id === ignoredLeaderId && !isHaltRequested(leader)) leader = null;
    const horizon = (vehicle.speed < 0.5 || (follower && follower.speed < 0.5)) ? 4.0 : LANE_CHANGE_DURATION;
    if (leader) {
      const frontGap = leader.position - longitudinalFootprintLength(leader) / 2 - vehicle.position - vehicle.length / 2;
      const latGap = Math.abs((leader.lateralPositionM ?? 0) - vehicle.lateralPositionM) - (lateralFootprintWidth(leader) + vehicle.width) / 2;
      const frontGapAtEnd = frontGap + ((leader.speed || 0) - (vehicle.speed || 0)) * horizon;
      if (frontGap < LATERAL_CLEARANCE_M && latGap < LATERAL_CLEARANCE_M && frontGapAtEnd < LATERAL_CLEARANCE_M) return false;
    }
    if (follower) {
      const rearGap = vehicle.position - vehicle.length / 2 - follower.position - longitudinalFootprintLength(follower) / 2;
      const latGap = Math.abs((follower.lateralPositionM ?? 0) - vehicle.lateralPositionM) - (lateralFootprintWidth(follower) + vehicle.width) / 2;
      const rearGapAtEnd = rearGap + ((vehicle.speed || 0) - (follower.speed || 0)) * horizon;
      if (rearGap < LATERAL_CLEARANCE_M && latGap < LATERAL_CLEARANCE_M && rearGapAtEnd < LATERAL_CLEARANCE_M) return false;
    }
    return true;
  }

  function registerEvent(
    state, vehicle, fromLane, toLane, targetLateralPositionM, returning, targetId, closureMerge
  ) {
    state.laneChanges += 1;
    const fromLateralPositionM = vehicle.lateralPositionM;
    const target = state.vehicles.find((other) => other.id === targetId);
    vehicle.laneChangeFrom = fromLane === toLane ? null : fromLane;
    vehicle.laneChangeElapsed = 0;
    vehicle.previousLaneChangeElapsed = 0;
    vehicle.lateralChangeFromM = fromLateralPositionM;
    vehicle.lateralChangeTargetM = targetLateralPositionM;
    vehicle.lateralChangeElapsed = 0;
    vehicle.previousLateralChangeElapsed = 0;
    vehicle.turnSignal = Math.sign(targetLateralPositionM - fromLateralPositionM);
    vehicle.steeringIntent = vehicle.turnSignal;
    vehicle.steeringTargetLane = toLane;
    vehicle.cooldown = COOLDOWN_STEPS;
    if (returning) {
      vehicle.returnLane = null;
      vehicle.returnLateralPositionM = null;
      vehicle.passingTargetId = null;
      vehicle.passedTarget = false;
      vehicle.passedTargetTime = null;
      state.eventText = `Vehicle ${vehicle.id + 1} has moved back into lane ${toLane + 1}.`;
      return;
    }
    vehicle.waitingForMerge = false;
    vehicle.returnLane = fromLane;
    vehicle.returnLateralPositionM = fromLateralPositionM;
    vehicle.passingTargetId = targetId;
    const targetName = target
      ? `${profiles[target.kind].label} ${target.id + 1}`
      : 'slower traffic';
    state.eventText = closureMerge
      ? `${profiles[vehicle.kind].label} ${vehicle.id + 1} moved to lane ${toLane + 1} to merge ahead of the closure.`
      : toLane === fromLane
        ? `${profiles[vehicle.kind].label} ${vehicle.id + 1} is moving aside to pass ${targetName}.`
        : `${profiles[vehicle.kind].label} ${vehicle.id + 1} moved to lane ${toLane + 1} to pass ${targetName}.`;
  }

  function proposalFor(world, state, vehicle) {
    if (vehicle.isCrashed) return null;
    if (isHaltRequested(vehicle)) {
      vehicle.turnSignal = 0;
      vehicle.steeringIntent = 0;
      vehicle.steeringTargetLane = vehicle.lane;
      return null;
    }
    if (vehicle.lateralChangeFromM !== null) {
      if (vehicle.speed < 0.5 && !vehicle.physicalPullout
        && (vehicle.lateralStallSteps || 0) > 20) {
        vehicle.lateralChangeFromM = null;
        vehicle.lateralChangeTargetM = null;
        vehicle.lateralChangeElapsed = 0;
        vehicle.lateralStallSteps = 0;
      } else {
        return null;
      }
    }
    if ((vehicle.stuckSteps || 0) > 40) {
      vehicle.returnLane = null; vehicle.returnLateralPositionM = null;
      vehicle.passingTargetId = null; vehicle.passedTarget = false; vehicle.passedTargetTime = null;
    }
    let { leader: currentLeader } = laneNeighbors(
      world, state.vehicles, vehicle.lane, vehicle.position, vehicle.id
    );
    vehicle.turnSignal = 0;
    vehicle.steeringIntent = 0;
    vehicle.steeringTargetLane = vehicle.lane;
    const leaderDistance = currentLeader
      ? currentLeader.position - currentLeader.length / 2 - vehicle.position - vehicle.length / 2
      : Infinity;
    const anticipatoryPass = currentLeader && currentLeader.kind !== 'barrier'
      && currentLeader.speed < vehicle.desiredSpeed - 1.5
      && leaderDistance <= vehicle.planningHorizonM;
    if (anticipatoryPass) {
      for (const lane of [vehicle.lane - 1, vehicle.lane + 1]) {
        if (lane < 0 || lane > 1 || !laneOpenFor(world, vehicle, lane)) continue;
        const target = lateralTrackPositions(vehicle, lane, state.vehicles, world)
          .sort((a, b) => Math.abs(a - vehicle.lateralPositionM) - Math.abs(b - vehicle.lateralPositionM))[0];
        if (target === undefined) continue;
        const neighbors = laneNeighbors(world, state.vehicles, lane, vehicle.position, vehicle.id, target);
        if (lateralPathIsClear(world, state.vehicles, vehicle, lane, target, vehicle.lateralChangeDuration)
          && safeGaps(vehicle, neighbors.leader, neighbors.follower)) {
          vehicle.turnSignal = Math.sign(target - vehicle.lateralPositionM);
          vehicle.steeringIntent = vehicle.turnSignal;
          vehicle.steeringTargetLane = lane;
          break;
        }
      }
    }
    if (vehicle.cooldown > 0 && (vehicle.stuckSteps || 0) < 40) return null;
    if (vehicle.cooldown > 0) vehicle.cooldown = 0;
    if (vehicle.returnLane !== null) {
      const blockedByStoppedLeader = currentLeader
        && currentLeader.kind !== 'barrier'
        && currentLeader.speed < 1.0
        && vehicle.speed < 1.0;
      const stuckInQueue = blockedByStoppedLeader
        && (currentLeader.speed < 0.5 && vehicle.speed < 0.5);
      if (!vehicle.passedTarget || state.time - vehicle.passedTargetTime < RETURN_LANE_DELAY
        || !laneOpenFor(world, vehicle, vehicle.returnLane)) {
        if (blockedByStoppedLeader) {
          vehicle.returnLane = null;
          vehicle.returnLateralPositionM = null;
          vehicle.passingTargetId = null;
          vehicle.passedTarget = false;
          vehicle.passedTargetTime = null;
        } else {
          return null;
        }
      } else {
        const returnLateralPositionM = vehicle.returnLateralPositionM;
        const { leader, follower } = laneNeighbors(
          world, state.vehicles, vehicle.returnLane, vehicle.position, vehicle.id,
          returnLateralPositionM
        );
        if (lateralPathIsClear(world, state.vehicles, vehicle, vehicle.returnLane, returnLateralPositionM)
          && safeGaps(vehicle, leader, follower)
          && idm(vehicle, leader) >= idm(vehicle, currentLeader) - 0.25) {
          return {
            vehicle, lane: vehicle.returnLane, lateralPositionM: returnLateralPositionM,
            gain: 0, returning: true
          };
        }
        if (stuckInQueue) {
          vehicle.returnLane = null;
          vehicle.returnLateralPositionM = null;
          vehicle.passingTargetId = null;
          vehicle.passedTarget = false;
          vehicle.passedTargetTime = null;
        } else if (blockedByStoppedLeader) {
          vehicle.returnLane = null;
          vehicle.returnLateralPositionM = null;
          vehicle.passingTargetId = null;
          vehicle.passedTarget = false;
          vehicle.passedTargetTime = null;
        } else {
          return null;
        }
      }
      currentLeader = laneNeighbors(world, state.vehicles, vehicle.lane, vehicle.position, vehicle.id).leader;
    }
    if (currentLeader && currentLeader.kind !== 'barrier' && (currentLeader.speed || 0) < 0.5 && vehicle.speed < 0.5) {
      vehicle.waitingForMerge = false;
      // allow stopped pull-out evaluation even if normal pass thresholds don't match
    }

    const barrierAhead = barrierBlocksLane(world, vehicle.lane)
      && world.barrierPositionM > vehicle.position + vehicle.length / 2;
    const barrierDistance = world.barrierPositionM - vehicle.position - vehicle.length / 2;
    const mergeZone = CLOSURE_MERGE_ZONE_MIN
      + ((vehicle.id * 37) % (CLOSURE_MERGE_ZONE_MAX - CLOSURE_MERGE_ZONE_MIN + 1));
    const closureDecisionDistance = Math.max(
      CLOSURE_MIN_LOOKAHEAD,
      mergeZone,
      vehicle.speed * (vehicle.headway + vehicle.reaction + LANE_CHANGE_DURATION + CLOSURE_LOOKAHEAD)
        + vehicle.speed ** 2 / (2 * vehicle.deceleration)
    );
    const hasOpenMergeLane = [vehicle.lane - 1, vehicle.lane + 1]
      .some((lane) => lane >= 0 && lane <= 1 && !barrierBlocksLane(world, lane));
    const needsClosureMerge = hasOpenMergeLane
      && barrierAhead && barrierDistance <= closureDecisionDistance;
    if (!currentLeader) {
      vehicle.waitingForMerge = false;
      return null;
    }
    const closingSpeed = vehicle.speed - currentLeader.speed;
    const passTarget = currentLeader;
    const currentGap = currentLeader.position - currentLeader.length / 2
      - vehicle.position - vehicle.length / 2;
    const queuedAtFullClosure = world.scenario === 'closure'
      && barrierAhead && barrierDistance <= closureDecisionDistance;
    const blockedBySlowLeader = !queuedAtFullClosure && currentLeader.kind !== 'barrier' && (currentLeader.speed < 1.0 || (currentLeader.speed < 0.5 && vehicle.speed < 0.5));
    const catchingSlowerLeader = !queuedAtFullClosure && currentLeader.kind !== 'barrier'
      && currentLeader.speed < vehicle.desiredSpeed - 1.5;
    const needsPass = !queuedAtFullClosure && currentLeader.kind !== 'barrier'
      && (closingSpeed >= MIN_PASSING_CLOSING_SPEED || blockedBySlowLeader || anticipatoryPass)
      && (currentGap <= Math.max(25, Math.max(closingSpeed, MIN_PASSING_CLOSING_SPEED) * PASSING_LOOKAHEAD,
        catchingSlowerLeader ? vehicle.planningHorizonM : 0) || blockedBySlowLeader);
    const stoppedQueuePullout = currentLeader.kind !== 'barrier'
      && currentLeader.speed < 0.5 && vehicle.speed < 0.5
      && currentLeader.width + vehicle.width + LATERAL_CLEARANCE_M > LANE_WIDTH_M;
    if (!needsClosureMerge && !needsPass && !blockedBySlowLeader) {
      vehicle.waitingForMerge = false;
      return null;
    }
    const currentAcceleration = idm(vehicle, currentLeader);
    let best = null;
    if ((needsPass || blockedBySlowLeader) && !needsClosureMerge && !stoppedQueuePullout) {
      for (const lateralPositionM of lateralTrackPositions(vehicle, vehicle.lane, state.vehicles, world)) {
        if (Math.abs(lateralPositionM - vehicle.lateralPositionM) < 0.35) continue;
        const passTargetLateralGap = Math.abs(lateralPositionM - passTarget.lateralPositionM)
          - (vehicle.width + passTarget.width) / 2;
        if (passTargetLateralGap < LATERAL_CLEARANCE_M - GEOMETRY_EPSILON_M) continue;
        let { leader, follower } = laneNeighbors(
          world, state.vehicles, vehicle.lane, vehicle.position, vehicle.id, lateralPositionM,
          null, passTarget.id
        );
        let clear = lateralPathIsClear(world, state.vehicles, vehicle, vehicle.lane, lateralPositionM,
          vehicle.lateralChangeDuration, passTarget.id);
        let safe = clear && safeGaps(vehicle, leader, follower, SAFE_FOLLOWER_DECELERATION, passTarget.id);
        if (!clear || !safe) continue;
        const gain = idm(vehicle, leader) - currentAcceleration;
        const sameLaneBonus = 1.5;
        const score = gain + sameLaneBonus - Math.abs(lateralPositionM - vehicle.lateralPositionM) * 0.05;
        const recentReverse = (state.time - (vehicle.lastLateralCompletedTime || -Infinity)) < 4.0
          && vehicle.lastLateralFromM !== null
          && vehicle.lastLateralTargetM !== null
          && Math.abs(lateralPositionM - vehicle.lastLateralFromM) < 0.15
          && Math.abs(vehicle.lateralPositionM - vehicle.lastLateralTargetM) < 0.15
          && vehicle.speed < 1.0;
        const recentOscillation = recentReverse || ((vehicle.stuckSteps || 0) > 10 && Math.abs(lateralPositionM - vehicle.lateralPositionM) < 0.25);
        if (recentOscillation && (vehicle.stuckSteps || 0) < 120) continue;
        const stoppedEscape = vehicle.speed < 0.5
          && leader
          && !isHaltRequested(leader)
          && leader.speed < 1.0
          && gain >= -1.5;
        if ((gain >= MIN_LANE_GAIN || stoppedEscape)
          && Math.abs(lateralPositionM - vehicle.lateralPositionM) >= 0.2
          && (!best || score > best.score)) {
          best = {
            vehicle, lane: vehicle.lane, lateralPositionM, gain, score, returning: false,
            targetId: passTarget.id, closureMerge: false
          };
        }
      }
    }
    for (const lane of [vehicle.lane - 1, vehicle.lane + 1]) {
      if (lane < 0 || lane > 1 || !laneOpenFor(world, vehicle, lane)) continue;
      const laneClosesAhead = barrierBlocksLane(world, lane)
        && world.barrierPositionM > vehicle.position + vehicle.length / 2
        && world.barrierPositionM - vehicle.position - vehicle.length / 2
          <= closureDecisionDistance;
      if (laneClosesAhead) continue;
      for (const lateralPositionM of lateralTrackPositions(vehicle, lane, state.vehicles, world)) {
        let { leader, follower } = laneNeighbors(
          world, state.vehicles, lane, vehicle.position, vehicle.id, lateralPositionM,
          null, passTarget.id
        );
        const physicalPullout = stoppedQueuePullout;
        const clear = lateralPathIsClear(world, state.vehicles, vehicle, lane, lateralPositionM,
          LANE_CHANGE_DURATION, passTarget.id, physicalPullout);
        const safe = clear && (physicalPullout || safeGaps(
          vehicle, leader, follower,
          needsClosureMerge ? 0.5 : SAFE_FOLLOWER_DECELERATION,
          passTarget.id
        ));
        if (!clear || !safe) continue;
        const gain = idm(vehicle, leader) - currentAcceleration;
        const closureGain = needsClosureMerge
          ? 1 + Math.max(0, (closureDecisionDistance - barrierDistance) / 20) : 0;
        const blockedBySlowLeader = !queuedAtFullClosure && currentLeader.kind !== 'barrier' && (currentLeader.speed < 1.0 || (currentLeader.speed < 0.5 && vehicle.speed < 0.5));
        const decisionGain = needsClosureMerge ? closureGain : (blockedBySlowLeader ? Math.max(gain, MIN_LANE_GAIN) : gain);
        const sameLanePassClear = !needsClosureMerge && (() => {
          for (const sl of lateralTrackPositions(vehicle, vehicle.lane, state.vehicles, world)) {
            if (Math.abs(sl - vehicle.lateralPositionM) < 0.2) continue;
            const n = laneNeighbors(world, state.vehicles, vehicle.lane, vehicle.position, vehicle.id, sl, null, passTarget.id);
            const slClear = lateralPathIsClear(world, state.vehicles, vehicle, vehicle.lane, sl, vehicle.lateralChangeDuration, passTarget.id);
            const slSafe = slClear && safeGaps(vehicle, n.leader, n.follower, SAFE_FOLLOWER_DECELERATION, passTarget.id);
            if (slClear && slSafe && idm(vehicle, n.leader) - currentAcceleration >= -0.5) return true;
          }
          return false;
        })();
        const stuckLong = (vehicle.stuckSteps || 0) > 20;
        const laneChangePenalty = (!stuckLong && sameLanePassClear) ? 2.5 : 0;
        const score = decisionGain - laneChangePenalty
          - Math.abs(lateralPositionM - vehicle.lateralPositionM) * 0.05;
        const stoppedEscape = !needsClosureMerge && vehicle.speed < 0.5
          && leader
          && !isHaltRequested(leader)
          && leader.speed < 1.0
          && gain >= -1.5;
        if ((needsClosureMerge || blockedBySlowLeader || gain >= MIN_LANE_GAIN || stoppedEscape)
          && Math.abs(lateralPositionM - vehicle.lateralPositionM) >= 0.2
          && (!best || score > best.score)) {
          best = {
            vehicle, lane, lateralPositionM,
            gain: decisionGain, score, returning: false,
            targetId: passTarget.id, closureMerge: needsClosureMerge, physicalPullout
          };
        }
      }
    }
    if (needsClosureMerge && !best && !vehicle.waitingForMerge) {
      state.eventText = `${profiles[vehicle.kind].label} ${vehicle.id + 1} is waiting for a safe gap before the closure.`;
    }
    vehicle.waitingForMerge = needsClosureMerge ? !best : false;
    return best;
  }

  function chooseArrivalKind(state) {
    let remaining = state.random();
    for (const [kind, share] of ARRIVAL_MIX) {
      remaining -= share;
      if (remaining <= 0) return kind;
    }
    return 'car';
  }

  function addArrival(world, state) {
    const kind = chooseArrivalKind(state);
    const lanes = state.random() < 0.5 ? [0, 1] : [1, 0];
    for (const lane of lanes) {
      const vehicle = createVehicle(state.nextId, kind, lane, 0, state.random, world.speedLimitKmh);
      const { leader } = laneNeighbors(
        world, state.vehicles, lane, 0, vehicle.id, vehicle.lateralPositionM, vehicle.width
      );
      const availableGap = leader ? leader.position - leader.length / 2 : Infinity;
      if (availableGap < vehicle.length / 2 + vehicle.minimumGap) continue;
      vehicle.speed *= 0.65;
      state.vehicles.push(vehicle);
      state.nextId += 1;
      return true;
    }
    return false;
  }

  function scheduleArrival(world, state) {
    const meanInterval = 60 / world.arrivalRatePerMin;
    const variation = world.variationPct / 100;
    const interval = meanInterval * (1 + (state.random() * 2 - 1) * variation);
    state.nextArrival = state.time + Math.max(0.5, interval);
  }

  // Time to collision at or below TTC_CRITICAL_S scores full risk; at or above
  // TTC_SAFE_S scores none; linear in between.
  const TTC_CRITICAL_S = 1.5;
  const TTC_SAFE_S = 6;
  // Required deceleration (m/s^2) at or below DECEL_COMFORT_MPS2 scores no risk; at or
  // above DECEL_CRITICAL_MPS2 it scores full risk; linear in between.
  const DECEL_COMFORT_MPS2 = 2;
  const DECEL_CRITICAL_MPS2 = 6;
  // Length of the rolling buffer of vehicle states kept before each collision record.
  const PRE_IMPACT_WINDOW_S = 3;

  function riskIndex(risk, snapshot, crashCount) {
    const speedComponent = Math.min(1, Math.max(0, snapshot.meanSpeedKmh / 100));
    const densityComponent = Math.min(1, Math.max(0, snapshot.densityVehiclesPerKmPerLane / 45));
    const ttc = snapshot.minTimeToCollisionS ?? null;
    const ttcComponent = ttc === null ? 0
      : Math.min(1, Math.max(0, (TTC_SAFE_S - ttc) / (TTC_SAFE_S - TTC_CRITICAL_S)));
    const requiredDecel = snapshot.maxRequiredDecelerationMps2 ?? 0;
    const decelComponent = requiredDecel <= DECEL_COMFORT_MPS2 ? 0
      : Math.min(1, (requiredDecel - DECEL_COMFORT_MPS2) / (DECEL_CRITICAL_MPS2 - DECEL_COMFORT_MPS2));
    const contactComponent = Math.min(1, snapshot.contactsPrevented / 12);
    const conflictComponent = Math.max(contactComponent, ttcComponent, decelComponent);
    const crashComponent = Math.min(1, crashCount / 3);
    const contributions = {
      speed: speedComponent * risk.speed,
      density: densityComponent * risk.density,
      conflict: conflictComponent * risk.conflict,
      crash: crashComponent * risk.crash
    };
    const score = (contributions.speed + contributions.density
      + contributions.conflict + contributions.crash) * 100;
    const top = Object.keys(contributions).reduce((a, b) => (contributions[b] > contributions[a] ? b : a));
    const explanations = {
      speed: `high average speed (${snapshot.meanSpeedKmh.toFixed(0)} km/h)`,
      density: `crowded road (${snapshot.densityVehiclesPerKmPerLane.toFixed(1)} vehicles/km/lane)`,
      conflict: decelComponent > Math.max(contactComponent, ttcComponent)
        ? (requiredDecel === Infinity
          ? 'a rear-end conflict with no room left to stop'
          : `hard braking to avoid a rear-end (${requiredDecel.toFixed(1)} m/s² needed)`)
        : ttcComponent >= contactComponent && ttc !== null
          ? `vehicles closing fast (shortest time to collision ${ttc.toFixed(1)} s)`
          : `contacts prevented (${snapshot.contactsPrevented})`,
      crash: `recorded collisions (${crashCount})`
    };
    const explanation = contributions[top] > 0
      ? `Mainly driven by ${explanations[top]}.`
      : 'No major risk factors right now.';
    return {
      score: Number(score.toFixed(2)),
      band: score >= 70 ? 'HIGH' : score >= 35 ? 'MODERATE' : 'LOW',
      explanation,
      components: {
        speed: speedComponent, density: densityComponent, conflict: conflictComponent,
        crash: crashComponent, timeToCollision: ttcComponent, deceleration: decelComponent
      }
    };
  }

  // Each following pair in a lane, measured bumper to bumper. A closed barrier counts as
  // a stopped leader for the nearest vehicle upstream of it. For each pair:
  //  - timeToCollisionS: gap / closing speed, when the follower is closing on the leader;
  //  - requiredDecelerationMps2: the constant braking the follower needs to stop exactly
  //    at the gap if the leader keeps its speed (closing^2 / (2 gap)); Infinity when the
  //    gap is already gone;
  //  - stoppingMarginM: gap left after the follower's reaction distance and its braking
  //    distance at its own comfortable deceleration. Negative means it cannot stop in time.
  // Pairs where nothing is closing have a null time and required deceleration.
  function followingPairs(world, state) {
    const pairs = [];
    const pairMetrics = (follower, gapM, closingMps, leaderId) => {
      const closing = closingMps > 0;
      const requiredDecel = !closing ? null
        : gapM > 0 ? (closingMps * closingMps) / (2 * gapM) : Infinity;
      const stoppingDistance = follower.speed * follower.reaction
        + (follower.speed * follower.speed) / (2 * follower.deceleration);
      return {
        followerId: follower.id,
        leaderId,
        gapM,
        closingSpeedMps: closingMps,
        timeToCollisionS: closing && gapM >= 0 ? gapM / closingMps : null,
        requiredDecelerationMps2: requiredDecel,
        stoppingMarginM: gapM - stoppingDistance
      };
    };
    const lanes = new Set(state.vehicles.map((vehicle) => vehicle.lane));
    for (const lane of lanes) {
      const ordered = state.vehicles
        .filter((vehicle) => vehicle.lane === lane)
        .sort((a, b) => b.position - a.position);
      for (let index = 0; index + 1 < ordered.length; index += 1) {
        const leader = ordered[index];
        const follower = ordered[index + 1];
        pairs.push(pairMetrics(
          follower,
          leader.position - leader.length / 2 - (follower.position + follower.length / 2),
          follower.speed - leader.speed,
          leader.id
        ));
      }
      if (barrierBlocksLane(world, lane)) {
        const nearest = ordered.find((vehicle) => vehicle.position < world.barrierPositionM);
        if (nearest) {
          pairs.push(pairMetrics(
            nearest,
            world.barrierPositionM - nearest.position - nearest.length / 2,
            nearest.speed,
            'barrier'
          ));
        }
      }
    }
    return pairs;
  }

  // Summary values used by the metrics snapshot and the risk index.
  function summarizePairs(pairs) {
    let minTime = null;
    let maxRequired = null;
    let shortfalls = 0;
    for (const pair of pairs) {
      if (pair.timeToCollisionS !== null && (minTime === null || pair.timeToCollisionS < minTime)) {
        minTime = pair.timeToCollisionS;
      }
      if (pair.requiredDecelerationMps2 !== null) {
        if (maxRequired === null || pair.requiredDecelerationMps2 > maxRequired) {
          maxRequired = pair.requiredDecelerationMps2;
        }
        if (pair.stoppingMarginM < 0) shortfalls += 1;
      }
    }
    return {
      minTimeToCollisionS: minTime === null ? null : Number(minTime.toFixed(3)),
      maxRequiredDecelerationMps2: maxRequired === null ? null : Number(maxRequired.toFixed(3)),
      stoppingShortfallPairs: shortfalls
    };
  }

  // Rolling buffer of vehicle states at the start of each fixed step, kept for the last
  // PRE_IMPACT_WINDOW_S seconds. It only explains collision records and never feeds back
  // into vehicle motion.
  function recordPreImpactSample(state) {
    state.preImpact.push({
      timeSeconds: state.time,
      vehicles: state.vehicles.map((vehicle) => ({
        vehicleId: vehicle.id,
        lane: vehicle.lane + 1,
        positionM: vehicle.position,
        lengthM: vehicle.length,
        widthM: vehicle.width,
        lateralPositionM: vehicle.lateralPositionM,
        speedMps: vehicle.speed,
        accelerationMps2: vehicle.acceleration
      }))
    });
    // Keeps samples from PRE_IMPACT_WINDOW_S before the latest one, inclusive.
    const cutoff = state.time - PRE_IMPACT_WINDOW_S - 1e-6;
    while (state.preImpact.length && state.preImpact[0].timeSeconds < cutoff) state.preImpact.shift();
  }

  // The buffered states of the two vehicles in a collision, with the bumper-to-bumper gap
  // and closing speed between them at each sample.
  function preImpactWindow(world, state, vehicle, leader) {
    const barrier = leader.id < 0;
    const samples = state.preImpact.map((sample) => {
      const follower = sample.vehicles.find((item) => item.vehicleId === vehicle.id);
      const lead = barrier ? { positionM: world.barrierPositionM, lengthM: 0, speedMps: 0 }
        : sample.vehicles.find((item) => item.vehicleId === leader.id);
      const involved = barrier ? [follower] : [follower, lead];
      const gapM = follower && lead
        ? lead.positionM - lead.lengthM / 2 - (follower.positionM + follower.lengthM / 2)
        : null;
      return {
        timeSeconds: sample.timeSeconds,
        gapM: gapM === null ? null : Number(gapM.toFixed(3)),
        closingSpeedMps: follower && lead ? Number((follower.speedMps - lead.speedMps).toFixed(3)) : null,
        vehicles: involved.filter(Boolean).map((item) => ({
          ...item,
          positionM: Number(item.positionM.toFixed(3)),
          lateralPositionM: Number(item.lateralPositionM.toFixed(3)),
          speedMps: Number(item.speedMps.toFixed(3)),
          accelerationMps2: Number(item.accelerationMps2.toFixed(3))
        }))
      };
    });
    return { windowSeconds: PRE_IMPACT_WINDOW_S, sampleIntervalSeconds: STEP, samples };
  }

  // Demonstration only: moves a follower into the car ahead of it so the
  // collision record can be shown. Changes the traffic state, so the page must
  // label it as a demonstration. Returns the record, or null if no pair exists.
  function forceDemonstrationCollision(world, state) {
    const lanes = [...new Set(state.vehicles.filter((v) => v.id >= 0).map((v) => v.lane))];
    for (const lane of lanes) {
      const ordered = state.vehicles
        .filter((v) => v.id >= 0 && v.lane === lane)
        .sort((a, b) => b.position - a.position);
      for (let index = 0; index + 1 < ordered.length; index += 1) {
        const leader = ordered[index];
        const follower = ordered[index + 1];
        follower.position = leader.position - 1;
        follower.previousPosition = follower.position;
        follower.lateralPositionM = leader.lateralPositionM;
        follower.previousLateralPositionM = leader.lateralPositionM;
        const record = observePotentialCollision(
          world, state, follower, leader, follower.position, leader.position
        );
        if (record) {
          record.demonstration = true;
          record.severity = 'demonstration';
          state.eventText = `Demonstration collision: vehicles ${leader.id + 1} and ${follower.id + 1} were placed into overlap.`;
          return record;
        }
      }
    }
    return null;
  }

  // Returns the new collision record, or null. The caller decides how to show it.
  function observePotentialCollision(world, state, vehicle, leader, position, leaderPosition) {
    if (!leader || leader.id < 0) return null;
    const pair = [vehicle.id, leader.id].sort((a, b) => a - b);
    const pairKey = pair.join(':');
    if (state.crashPairs.has(pairKey)) return null;
    const overlapLength = vehicle.position + vehicle.length / 2
      - (leaderPosition - leader.length / 2);
    const overlapWidth = (vehicle.width + leader.width) / 2
      - Math.abs(vehicle.lateralPositionM - leader.lateralPositionM);
    if (overlapLength <= 0 || overlapWidth <= 0) return null;
    const record = {
      eventType: 'collision',
      crashId: state.nextCrashId++,
      timeSeconds: state.time,
      impactPositionM: Number(((position + leaderPosition) / 2).toFixed(3)),
      signalState: null,
      cause: leader.kind === 'barrier' ? 'barrier-overlap' : 'following-distance-overlap',
      severity: 'simulated-observation',
      relativeSpeedKmh: Number((Math.abs(vehicle.speed - leader.speed) * 3.6).toFixed(3)),
      riskIndex: null,
      preImpactWindow: preImpactWindow(world, state, vehicle, leader),
      recordedAtStep: state.stepCount,
      geometry: {
        roadLengthM: ROAD_LENGTH,
        laneWidthM: LANE_WIDTH_M,
        overlapLengthM: Number(overlapLength.toFixed(3)),
        overlapWidthM: Number(overlapWidth.toFixed(3))
      },
      vehicles: [vehicle, leader].map((item) => ({
        vehicleId: item.id,
        type: profiles[item.kind].label,
        speedKmh: Number((item.speed * 3.6).toFixed(3)),
        lane: item.lane + 1,
        positionM: Number((item.id === vehicle.id ? position : leaderPosition).toFixed(3)),
        lengthM: Number(item.length.toFixed(3)),
        widthM: Number(item.width.toFixed(3)),
        lateralPositionM: Number(item.lateralPositionM.toFixed(3)),
        accelerationMps2: Number(item.acceleration.toFixed(3))
      }))
    };
    record.riskIndex = riskIndex(world.risk, {
      meanSpeedKmh: ((vehicle.speed + leader.speed) / 2) * 3.6,
      densityVehiclesPerKmPerLane: state.vehicles.length / (ROAD_LENGTH / 1000 * 2),
      contactsPrevented: state.preventedContacts
    }, state.crashes.length);
    state.crashPairs.add(pairKey);
    state.crashes.push(record);
    state.totalCrashes = (state.totalCrashes || 0) + 1;
    state.eventLog.push(record);
    state.eventText = `Collision observed between vehicle ${pair[0] + 1} and vehicle ${pair[1] + 1}.`;
    return record;
  }

  function collisionSeverity(deltaVKmh) {
    return deltaVKmh < 15 ? 'minor' : deltaVKmh < 40 ? 'major' : 'severe';
  }

  function rotatedHalfExtents(vehicle) {
    const yaw = vehicle.yawOffsetRad || 0;
    const c = Math.abs(Math.cos(yaw));
    const s = Math.abs(Math.sin(yaw));
    return {
      x: (vehicle.length * c + vehicle.width * s) / 2,
      z: (vehicle.length * s + vehicle.width * c) / 2
    };
  }

  function resolveVehicleCollisions(world, state) {
    const vehicles = state.vehicles;
    let resolved = false;
    // A few sweeps are enough to separate a newly formed pile-up without allowing
    // discrete vehicles to pass through one another during a fixed time step.
    for (let sweep = 0; sweep < Math.max(12, vehicles.length * 4); sweep += 1) {
      let changed = false;
      for (let i = 0; i < vehicles.length; i += 1) {
        const a = vehicles[i];
        const ah = rotatedHalfExtents(a);
        for (let j = i + 1; j < vehicles.length; j += 1) {
          const b = vehicles[j];
          const bh = rotatedHalfExtents(b);
          const dx = b.position - a.position;
          const dz = b.lateralPositionM - a.lateralPositionM;
          const overlapX = ah.x + bh.x - Math.abs(dx);
          const overlapZ = ah.z + bh.z - Math.abs(dz);
          if (overlapX <= 1e-5 || overlapZ <= 1e-5) continue;

          const axis = overlapX <= overlapZ ? 'x' : 'z';
          const penetration = (axis === 'x' ? overlapX : overlapZ) + 0.001;
          const nx = axis === 'x' ? (dx < 0 ? -1 : 1) : 0;
          const nz = axis === 'z' ? (dz < 0 ? -1 : 1) : 0;
          const invMass = (vehicle) => isHaltRequested(vehicle) ? 0 : 1 / Math.max(1, vehicle.massKg || 1350);
          let invA = invMass(a);
          let invB = invMass(b);
          if (invA + invB === 0) invA = invB = 0.5;
          const invTotal = invA + invB;
          a.position -= nx * penetration * invA / invTotal;
          b.position += nx * penetration * invB / invTotal;
          a.lateralPositionM -= nz * penetration * invA / invTotal;
          b.lateralPositionM += nz * penetration * invB / invTotal;

          const vaX = a.speed;
          const vbX = b.speed;
          const vaZ = (a.lateralSpeedMps || 0) + (a.impactLateralSpeedMps || 0);
          const vbZ = (b.lateralSpeedMps || 0) + (b.impactLateralSpeedMps || 0);
          const relativeNormal = (vbX - vaX) * nx + (vbZ - vaZ) * nz;
          const impactClosingMps = Math.max(0, -relativeNormal);
          let impulseNs = 0;
          if (relativeNormal < 0 && invTotal > 0) {
            impulseNs = -(1 + 0.25) * relativeNormal / invTotal;
            a.speed = vaX - impulseNs * invA * nx;
            b.speed = vbX + impulseNs * invB * nx;
            a.impactLateralSpeedMps = (a.impactLateralSpeedMps || 0) - impulseNs * invA * nz;
            b.impactLateralSpeedMps = (b.impactLateralSpeedMps || 0) + impulseNs * invB * nz;
          }

          const tangentSpeed = axis === 'x' ? vbZ - vaZ : vbX - vaX;
          const yawKick = Math.max(-0.45, Math.min(0.45, tangentSpeed * 0.035));
          const pair = [a.id, b.id].sort((left, right) => left - right);
          const pairKey = pair.join(':');
          if (!state.crashPairs.has(pairKey)) {
            const deltaVKmh = impactClosingMps * 3.6;
            const severity = collisionSeverity(deltaVKmh);
            const crashTime = Number((state.time + STEP).toFixed(3));
            for (const [vehicle, yawKickForVehicle] of [[a, yawKick], [b, -yawKick]]) {
              if (!vehicle.isCrashed) {
                vehicle.isCrashed = true;
                vehicle.crashTime = crashTime;
                vehicle.crashStopDurationS = sample(state.random, [0.4, 1.2]);
                vehicle.crashStopUntil = crashTime + vehicle.crashStopDurationS;
                vehicle.wheelDamage = true;
              }
              vehicle.crashSeverity = vehicle.crashSeverity === 'severe' || severity === 'severe'
                ? 'severe'
                : vehicle.crashSeverity === 'major' || severity === 'major' ? 'major' : 'minor';
              vehicle.yawOffsetRad = Math.max(-0.45, Math.min(0.45, (vehicle.yawOffsetRad || 0) + yawKickForVehicle));
            }
            const x = Number(((a.position + b.position) / 2).toFixed(3));
            const z = Number(((a.lateralPositionM + b.lateralPositionM) / 2).toFixed(3));
            const riskWeights = world.risk || world.riskConfig || { speed: 0.25, density: 0.25, conflict: 0.25, crash: 0.25 };
            const record = {
              id: state.nextCrashId,
              time: crashTime,
              x,
              z,
              deltaVMps: Number(impactClosingMps.toFixed(4)),
              deltaVKmh: Number(deltaVKmh.toFixed(3)),
              vehicleAId: pair[0],
              vehicleBId: pair[1],
              impulseNs: Number(impulseNs.toFixed(3)),
              contactNormal: { x: nx, z: nz },
              preImpactVelocityA: { x: Number(vaX.toFixed(8)), z: Number(vaZ.toFixed(8)) },
              preImpactVelocityB: { x: Number(vbX.toFixed(8)), z: Number(vbZ.toFixed(8)) },
              postImpactVelocityA: { x: Number(a.speed.toFixed(8)), z: Number((a.lateralSpeedMps + a.impactLateralSpeedMps).toFixed(8)) },
              postImpactVelocityB: { x: Number(b.speed.toFixed(8)), z: Number((b.lateralSpeedMps + b.impactLateralSpeedMps).toFixed(8)) },
              massKgA: a.massKg,
              massKgB: b.massKg,
              severity,
              eventType: 'collision',
              crashId: state.nextCrashId++,
              timeSeconds: state.time,
              impactPositionM: x,
              cause: axis === 'x' ? 'following-distance-overlap' : 'lateral-contact',
              relativeSpeedKmh: Number(deltaVKmh.toFixed(3)),
              preImpactWindow: preImpactWindow(world, state, a, b),
              recordedAtStep: state.stepCount + 1,
              geometry: {
                roadLengthM: ROAD_LENGTH,
                laneWidthM: LANE_WIDTH_M,
                overlapLengthM: Number(overlapX.toFixed(3)),
                overlapWidthM: Number(overlapZ.toFixed(3))
              },
              a: pair[0],
              b: pair[1],
              vehicles: [a, b].map((vehicle) => ({
                vehicleId: vehicle.id,
                type: profiles[vehicle.kind].label,
                speedKmh: Number((vehicle.speed * 3.6).toFixed(3)),
                lane: vehicle.lane + 1,
                positionM: Number(vehicle.position.toFixed(3)),
                lengthM: Number(vehicle.length.toFixed(3)),
                widthM: Number(vehicle.width.toFixed(3)),
                lateralPositionM: Number(vehicle.lateralPositionM.toFixed(3)),
                accelerationMps2: Number(vehicle.acceleration.toFixed(3))
              }))
            };
            record.riskIndex = riskIndex(riskWeights, {
              meanSpeedKmh: ((a.speed + b.speed) / 2) * 3.6,
              densityVehiclesPerKmPerLane: vehicles.length / (ROAD_LENGTH / 1000 * 2),
              contactsPrevented: state.preventedContacts
            }, state.totalCrashes + 1);
            state.crashPairs.add(pairKey);
            state.crashes.push(record);
            state.totalCrashes += 1;
            state.eventLog.push(record);
            state.eventText = `Collision observed between vehicle ${pair[0] + 1} and vehicle ${pair[1] + 1}.`;
          }
          changed = true;
          resolved = true;
        }
      }
      if (!changed) break;
    }

    // Dense three-plus-vehicle contacts can slowly reintroduce a tiny overlap as
    // each pair is resolved. Finish with a one-sided positional correction so the
    // fixed step always ends with disjoint physical footprints.
    for (let sweep = 0; sweep < vehicles.length * 2; sweep += 1) {
      let changed = false;
      for (let i = 0; i < vehicles.length; i += 1) {
        const a = vehicles[i];
        const ah = rotatedHalfExtents(a);
        for (let j = i + 1; j < vehicles.length; j += 1) {
          const b = vehicles[j];
          const bh = rotatedHalfExtents(b);
          const dx = b.position - a.position;
          const dz = b.lateralPositionM - a.lateralPositionM;
          const overlapX = ah.x + bh.x - Math.abs(dx);
          const overlapZ = ah.z + bh.z - Math.abs(dz);
          if (overlapX <= 1e-5 || overlapZ <= 1e-5) continue;
          const aMovable = !isHaltRequested(a);
          const bMovable = !isHaltRequested(b);
          const shift = (Math.min(overlapX, overlapZ) + 0.002);
          if (overlapX <= overlapZ || (!aMovable && !bMovable)) {
            if (dx > 0 || (dx === 0 && a.id < b.id)) {
              if (aMovable) a.position -= shift;
              else b.position += shift;
            } else if (bMovable) b.position -= shift;
            else a.position += shift;
          } else {
            const direction = dz < 0 ? -1 : 1;
            const aMin = -LANE_WIDTH_M / 2 + lateralFootprintWidth(a) / 2;
            const bMax = 1.5 * LANE_WIDTH_M - LANE_WIDTH_M / 2 - lateralFootprintWidth(b) / 2;
            if ((direction < 0 && aMovable && a.lateralPositionM - shift >= aMin)
              || !bMovable) a.lateralPositionM -= direction * shift;
            else if ((direction > 0 && bMovable && b.lateralPositionM + shift <= bMax)
              || !aMovable) b.lateralPositionM += direction * shift;
            else if (aMovable) a.position -= Math.sign(dx || 1) * shift;
            else if (bMovable) b.position += Math.sign(dx || 1) * shift;
          }
          changed = true;
        }
      }
      if (!changed) break;
    }
    return resolved;
  }

  // Advances the model by one fixed step. Does not sample frames or touch the DOM.
  function step(world, state) {
    const requestedWreckClearanceS = Number(world.wreckClearanceS ?? DEFAULT_WRECK_CLEARANCE_S);
    const wreckClearanceS = Number.isFinite(requestedWreckClearanceS)
      ? Math.max(0, requestedWreckClearanceS) : DEFAULT_WRECK_CLEARANCE_S;
    state.vehicles = state.vehicles.filter((vehicle) => !vehicle.isCrashed
      || state.time - vehicle.crashTime < wreckClearanceS);
    const roadLimitMps = world.speedLimitKmh / 3.6;
    for (const vehicle of state.vehicles) {
      vehicle.speedLimitMps = roadLimitMps;
      vehicle.desiredSpeed = Math.min(vehicle.classMaxSpeedKmh / 3.6, roadLimitMps * vehicle.speedRatio);
    }
    capturePerception(state);
    recordPreImpactSample(state);
    const proposals = state.vehicles.map((vehicle) => proposalFor(world, state, vehicle)).filter(Boolean);
    proposals.sort((a, b) => b.gain - a.gain || a.vehicle.id - b.vehicle.id);
    for (const proposal of proposals) {
      const { vehicle, lane, lateralPositionM } = proposal;
      const { leader, follower } = laneNeighbors(
        world, state.vehicles, lane, vehicle.position, vehicle.id, lateralPositionM,
        null, proposal.targetId
      );
      if (!lateralPathIsClear(world, state.vehicles, vehicle, lane, lateralPositionM, vehicle.lateralChangeDuration,
        proposal.targetId, proposal.physicalPullout)
        || (!proposal.physicalPullout && !safeGaps(vehicle, leader, follower,
          SAFE_FOLLOWER_DECELERATION, proposal.targetId))) continue;
      const fromLane = vehicle.lane;
      vehicle.lane = lane;
      registerEvent(
        state, vehicle, fromLane, lane, lateralPositionM,
        proposal.returning, proposal.targetId, proposal.closureMerge
      );
      vehicle.physicalPullout = !!proposal.physicalPullout;
    }

    const ordered = state.vehicles.map((vehicle) => ({ ...vehicle }))
      .sort((a, b) => b.position - a.position || a.id - b.id);
    const nextPosition = new Map();
    const nextSpeeds = new Map();
    const nextAccelerations = new Map();
    const nextLateralStates = new Map();
    for (const vehicle of ordered) {
      const { leader: detectedLeader } = laneNeighbors(
        world, state.vehicles, vehicle.lane, vehicle.position, vehicle.id
      );
      const passingTarget = vehicle.passingTargetId === null
        ? null
        : state.vehicles.find((other) => other.id === vehicle.passingTargetId);
      const passingTargetIsLaterallyClear = passingTarget
        && Math.abs(vehicle.lateralPositionM - passingTarget.lateralPositionM)
          - (vehicle.width + passingTarget.width) / 2 >= LATERAL_CLEARANCE_M;
      const passingTargetIdToIgnore = passingTargetIsLaterallyClear
        ? passingTarget.id
        : null;
      const { leader: effectiveLeader } = laneNeighbors(
        world, state.vehicles, vehicle.lane, vehicle.position, vehicle.id,
        vehicle.lateralPositionM, null, passingTargetIdToIgnore
      );
      const leader = detectedLeader
        && passingTarget === detectedLeader
        && passingTargetIsLaterallyClear
        ? effectiveLeader
        : detectedLeader;
      const acceleration = humanFollowingAcceleration(world, state, vehicle);
      const speed = vehicle.isCrashed
        ? vehicle.speed
        : Math.max(0, Math.min(requestedSpeed(vehicle), vehicle.speed + acceleration * STEP));
      let nextSpeed = vehicle.isCrashed
        ? (state.time + STEP >= (vehicle.crashStopUntil ?? Infinity) ? 0 : vehicle.speed + acceleration * STEP)
        : speed;
      let position = vehicle.position + (vehicle.speed + nextSpeed) * 0.5 * STEP;
      // Work-zone barriers remain fixed geometric constraints. Vehicle contact is
      // handled after integration so a delayed driver can actually hit a vehicle.
      if (leader?.id < 0) {
        const leaderPosition = leader.id < 0 ? leader.position : nextPosition.get(leader.id);
        const physicalMaximum = leaderPosition
          - (vehicle.length + leader.length) / 2
          - (leader.id < 0 ? vehicle.minimumGap : 0);
        const maximum = Math.max(vehicle.position, physicalMaximum);
        if (position > maximum) {
          nextSpeed = Math.max(0, Math.min(
            speed,
            2 * (maximum - vehicle.position) / STEP - vehicle.speed
          ));
          position = vehicle.position + (vehicle.speed + nextSpeed) * 0.5 * STEP;
          if (position > maximum) position = maximum;
        }
      }
      nextPosition.set(vehicle.id, position);
      nextSpeeds.set(vehicle.id, nextSpeed);
      nextAccelerations.set(vehicle.id, (nextSpeed - vehicle.speed) / STEP);
      let lateralPositionM = vehicle.lateralPositionM;
      let lateralChangeElapsed = vehicle.lateralChangeElapsed;
      let lateralChangeFromM = vehicle.lateralChangeFromM;
      let lateralChangeTargetM = vehicle.lateralChangeTargetM;
      if (vehicle.isCrashed) {
        lateralChangeFromM = null;
        lateralChangeTargetM = null;
      } else if (lateralChangeFromM !== null) {
        const changeDuration = vehicle.lateralChangeDuration;
        const proposedElapsed = Math.min(changeDuration, lateralChangeElapsed + STEP);
        const progress = proposedElapsed / changeDuration;
        const easedProgress = progress * progress * (3 - 2 * progress);
        const proposedLateralPositionM = lateralChangeFromM
          + (lateralChangeTargetM - lateralChangeFromM) * easedProgress;
        if (lateralPathIsClear(
          world, state.vehicles, vehicle, vehicle.lane, proposedLateralPositionM, STEP,
          vehicle.passingTargetId, vehicle.physicalPullout
        )) {
          lateralPositionM = proposedLateralPositionM;
          lateralChangeElapsed = proposedElapsed;
          vehicle.lateralStallSteps = 0;
        } else if (vehicle.speed < 0.5) {
          vehicle.lateralStallSteps = (vehicle.lateralStallSteps || 0) + 1;
          // try to inch to nearest clear intermediate position
          for (let back = 1; back <= 4; back++) {
            const p2 = Math.max(0, progress - back * 0.05);
            const e2 = p2 * p2 * (3 - 2 * p2);
            const cand = lateralChangeFromM + (lateralChangeTargetM - lateralChangeFromM) * e2;
            if (Math.abs(cand - lateralPositionM) < 0.01) continue;
            if (lateralPathIsClear(world, state.vehicles, vehicle, vehicle.lane, cand, STEP, vehicle.passingTargetId)) {
              lateralPositionM = cand;
              lateralChangeElapsed = Math.min(changeDuration, lateralChangeElapsed + STEP * 0.25);
              break;
            }
          }
        }
        if ((vehicle.lateralStallSteps || 0) > 20 && vehicle.speed < 0.5 && !vehicle.physicalPullout) {
          lateralChangeFromM = null;
          lateralChangeTargetM = null;
          vehicle.physicalPullout = false;
          vehicle.lateralStallSteps = 0;
          vehicle.cooldown = Math.max(vehicle.cooldown, 12);
        }
        if (lateralChangeElapsed >= changeDuration) {
          lateralPositionM = lateralChangeTargetM;
          lateralChangeFromM = null;
          lateralChangeTargetM = null;
        }
      }
      if (vehicle.impactLateralSpeedMps) {
        const roadMin = -LANE_WIDTH_M / 2 + vehicle.width / 2;
        const roadMax = 1.5 * LANE_WIDTH_M - LANE_WIDTH_M / 2 - vehicle.width / 2;
        lateralPositionM = Math.max(roadMin, Math.min(roadMax,
          lateralPositionM + vehicle.impactLateralSpeedMps * STEP));
      }
      nextLateralStates.set(vehicle.id, {
        lateralPositionM, lateralChangeElapsed, lateralChangeFromM, lateralChangeTargetM
      });
    }
    for (const vehicle of state.vehicles) {
      vehicle.previousPosition = vehicle.position;
      vehicle.position = nextPosition.get(vehicle.id);
      vehicle.speed = nextSpeeds.get(vehicle.id);
      vehicle.acceleration = nextAccelerations.get(vehicle.id);
      if (isHaltRequested(vehicle)) {
        vehicle.speed = 0;
        vehicle.acceleration = 0;
        vehicle.position = vehicle.previousPosition;
        vehicle.lateralPositionM = vehicle.previousLateralPositionM;
        vehicle.lateralChangeFromM = null;
        vehicle.lateralChangeTargetM = null;
        vehicle.lateralChangeElapsed = 0;
        vehicle.previousLateralChangeElapsed = 0;
        vehicle.laneChangeFrom = null;
        vehicle.laneChangeElapsed = 0;
        vehicle.previousLaneChangeElapsed = 0;
        vehicle.lateralSpeedMps = 0;
        vehicle.passingTargetId = null;
        vehicle.passedTarget = false;
        vehicle.passedTargetTime = null;
        vehicle.waitingForMerge = false;
        vehicle.returnLane = null;
        vehicle.returnLateralPositionM = null;
        vehicle.physicalPullout = false;
      }
      if (vehicle.cooldown > 0) {
        if ((vehicle.stuckSteps || 0) > 40) vehicle.cooldown = 0;
        else { vehicle.cooldown -= 1; }
      }
      if (!isHaltRequested(vehicle) && vehicle.speed < 0.2 && (vehicle.lateralChangeFromM === null || (vehicle.lateralStallSteps || 0) > 10)) {
        vehicle.stuckSteps = (vehicle.stuckSteps || 0) + 1;
      } else if (vehicle.speed >= 0.5) {
        vehicle.stuckSteps = 0;
      }
      vehicle.previousLateralPositionM = vehicle.lateralPositionM;
      const lateralState = nextLateralStates.get(vehicle.id);
      if (vehicle.lateralChangeFromM !== null) {
        vehicle.previousLateralChangeElapsed = vehicle.lateralChangeElapsed;
        vehicle.lateralPositionM = lateralState.lateralPositionM;
        vehicle.lateralChangeElapsed = lateralState.lateralChangeElapsed;
        vehicle.lateralChangeFromM = lateralState.lateralChangeFromM;
        vehicle.lateralChangeTargetM = lateralState.lateralChangeTargetM;
        if (vehicle.lateralChangeTargetM !== null && Math.abs(vehicle.lateralChangeTargetM - vehicle.lateralPositionM) < 0.01) {
          const completedFromM = vehicle.lateralChangeFromM;
          const completedTargetM = vehicle.lateralChangeTargetM;
          vehicle.lateralPositionM = vehicle.lateralChangeTargetM;
          vehicle.lateralChangeFromM = null;
          vehicle.lateralChangeTargetM = null;
          vehicle.turnSignal = 0;
          vehicle.steeringIntent = 0;
          vehicle.steeringTargetLane = vehicle.lane;
          vehicle.physicalPullout = false;
          vehicle.lateralChangeElapsed = vehicle.lateralChangeDuration;
          if (completedFromM !== null) {
            const isReversal = vehicle.lastLateralTargetM !== null
              && Math.abs(completedTargetM - vehicle.lastLateralFromM) < 0.15
              && Math.abs(completedFromM - vehicle.lastLateralTargetM) < 0.15;
            vehicle.lastLateralFromM = completedFromM;
            vehicle.lastLateralTargetM = completedTargetM;
            vehicle.lastLateralCompletedTime = state.time;
            vehicle.lateralStallSteps = 0;
            if (isReversal && vehicle.speed < 0.8) {
              vehicle.cooldown = Math.max(vehicle.cooldown, 60);
            }
          }
        }
      }
      vehicle.lateralSpeedMps = (vehicle.lateralPositionM - vehicle.previousLateralPositionM) / STEP;
      vehicle.impactLateralSpeedMps *= Math.exp(-4 * STEP);
      if (Math.abs(vehicle.impactLateralSpeedMps) < 0.02) vehicle.impactLateralSpeedMps = 0;
      if (vehicle.laneChangeFrom !== null) {
        vehicle.previousLaneChangeElapsed = vehicle.laneChangeElapsed;
        vehicle.laneChangeElapsed = vehicle.lateralChangeElapsed;
        if (vehicle.lateralChangeFromM === null) {
          vehicle.laneChangeFrom = null;
          vehicle.laneChangeElapsed = vehicle.lateralChangeDuration;
        }
      }
    }

    resolveVehicleCollisions(world, state);

    const byId = new Map(state.vehicles.map((vehicle) => [vehicle.id, vehicle]));
    for (const vehicle of state.vehicles) {
      if (vehicle.passingTargetId === null) continue;
      const target = byId.get(vehicle.passingTargetId);
      const lateralGap = target
        ? Math.abs(vehicle.lateralPositionM - target.lateralPositionM)
          - (vehicle.width + target.width) / 2
        : -Infinity;
      if (target
        && lateralGap >= LATERAL_CLEARANCE_M
        && vehicle.position > target.position + (vehicle.length + target.length) / 2) {
        state.overtakes += 1;
        state.eventText = `${profiles[vehicle.kind].label} ${vehicle.id + 1} passed vehicle ${target.id + 1}.`;
        vehicle.passingTargetId = null;
        vehicle.passedTarget = true;
        vehicle.passedTargetTime = state.time;
      }
    }
    const remaining = [];
    for (const vehicle of state.vehicles) {
      if (vehicle.position - vehicle.length / 2 < ROAD_LENGTH) remaining.push(vehicle);
      else state.exited += 1;
    }
    state.vehicles = remaining;
    state.time = Math.round((state.time + STEP) * 1000) / 1000;
    state.stepCount += 1;
    if (state.time >= state.nextArrival) {
      if (addArrival(world, state)) {
        state.entryBlockedSince = null;
        scheduleArrival(world, state);
      } else {
        if (state.entryBlockedSince === null) state.entryBlockedSince = state.time;
        if (state.time - state.entryBlockedSince >= ENTRY_SPILLBACK_DURATION) {
          state.endReached = true;
          state.eventText = 'Simulation stopped: congestion backed up to the upstream entrance (0 m).';
        } else {
          state.nextArrival = state.time + 0.5;
        }
      }
    }
  }

  function createState(world) {
    const random = seededRandom(world.seed);
    const vehicles = initialFleet
      .map(([kind, lane, position], id) => createVehicle(id, kind, lane, position, random, world.speedLimitKmh))
      .filter((vehicle) => !barrierBlocksLane(world, vehicle.lane)
        || vehicle.position + vehicle.length / 2 + vehicle.minimumGap < world.barrierPositionM);
    const crashes = [];
    return {
      time: 0, seed: world.seed, vehicles, overtakes: 0, laneChanges: 0, preventedContacts: 0,
      perceptionHistory: [],
      stepCount: 0,
      exited: 0, endReached: false, entryBlockedSince: null,
      nextId: initialFleet.length, random,
      nextArrival: 0,
      events: [],
      frames: [],
      eventLog: [],
      crashes,
      crashEvents: crashes,
      totalCrashes: 0,
      preImpact: [],
      crashPairs: new Set(),
      nextCrashId: 1,
      settings: null,
      eventText: 'Ready. Change the settings or press Play to begin.'
    };
  }

  function metricsSnapshot(world, state) {
    const counts = { car: 0, motorcycle: 0, rickshaw: 0, bus: 0, truck: 0 };
    let speedTotal = 0;
    let queue = 0;
    for (const vehicle of state.vehicles) {
      counts[vehicle.kind] += 1;
      speedTotal += Math.abs(vehicle.speed);
      if (barrierBlocksLane(world, vehicle.lane)
        && vehicle.position + vehicle.length / 2 >= world.barrierPositionM - 60
        && vehicle.position + vehicle.length / 2 < world.barrierPositionM
        && vehicle.speed < 0.7) queue += 1;
    }
    return {
      timeSeconds: state.time,
      ...summarizePairs(followingPairs(world, state)),
      barrierPositionM: world.scenario === 'busy' ? null : world.barrierPositionM,
      vehiclesOnRoad: state.vehicles.length,
      vehicleCounts: counts,
      meanSpeedKmh: state.vehicles.length ? speedTotal / state.vehicles.length * 3.6 : 0,
      densityVehiclesPerKmPerLane: state.vehicles.length / (ROAD_LENGTH / 1000 * 2),
      queueAtBarrier: queue,
      exitedVehicles: state.exited,
      completedOvertakes: state.overtakes,
      laneChanges: state.laneChanges,
      contactsPrevented: state.preventedContacts,
      totalCrashes: state.totalCrashes
    };
  }

  const api = Object.freeze({
    SIM_CONFIG, STEP, ROAD_LENGTH, LANE_WIDTH_M, LATERAL_CLEARANCE_M, GEOMETRY_EPSILON_M,
    DEFAULT_INCIDENT_RATE, DEFAULT_WRECK_CLEARANCE_S,
    SUBLANE_COUNT, ENTRY_SPILLBACK_DURATION, LANE_CHANGE_DURATION, MIN_LANE_GAIN,
    MIN_PASSING_CLOSING_SPEED, PASSING_LOOKAHEAD, RETURN_LANE_DELAY,
    SAFE_FOLLOWER_DECELERATION, COOLDOWN_STEPS, CLOSURE_LOOKAHEAD, CLOSURE_MIN_LOOKAHEAD,
    SPEED_TARGET_OPTIONS_KMH, SPEED_TARGET_MAX_KMH, SPEED_TARGET_CONGESTION_MARGIN_KMH,
    SPEED_TARGET_SOFT_LIMIT_MARGIN_KMH, ARRIVAL_MIX,
    profiles, initialFleet,
    seededRandom, sample, createVehicle, requestedSpeed, vehicleLeader, safeSpeedFor,
    barrierBlocksLane, barrierLeader, laneOpenFor, occupiedLanes, laneNeighbors,
    lateralBounds, lateralTrackPositions, lateralPathIsClear, idm, safeGaps,
    registerEvent, proposalFor, chooseArrivalKind, addArrival, scheduleArrival,
    riskIndex, observePotentialCollision, forceDemonstrationCollision, step, createState, metricsSnapshot,
    followingPairs, summarizePairs
  });
  if (typeof window !== 'undefined') window.FlowlineSim = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
