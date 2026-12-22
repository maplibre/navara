---
title: Common Types
description: API Reference for common types shared across the APIs of navara_three
sidebar:
  order: 1030
---

This page documents types that several APIs of `navara_three` share.

## Vec2

A plain object type representing a 2D vector.

```typescript
type Vec2 = { x: number; y: number };
```

### Properties

#### x

**Type:** `number`

**Description:** X coordinate value.

#### y

**Type:** `number`

**Description:** Y coordinate value.

## XYZ

A plain object type representing a 3D vector or point.

```typescript
type XYZ = { x: number; y: number; z: number };
```

### Properties

#### x

**Type:** `number`

**Description:** X coordinate value.

#### y

**Type:** `number`

**Description:** Y coordinate value.

#### z

**Type:** `number`

**Description:** Z coordinate value.

## TimeInput :since[0.4.1]

An instant, accepted by:

- `atmosphere.date` and [`AtmosphereOptions.date`](../../../three/api/atmosphere/#atmosphereoptions)
- `time` and `getPosition()` of [SampledPositionMotionDesc](../../../three_default_descs/motion-desc/sampled-position-motion-desc/#time)
- `setTime()` of a [CZMLDocument](../../../three_plugins/czmlplugin/api/#settimetime)
- [`timeToFrame()`](../../../three_flood_mesh/api/series-functions/#timetoframe--frametotime) of `@navaramap/three-flood-mesh`

```typescript
type TimeInput = Date | number | Temporal.Instant | Temporal.ZonedDateTime;
```

A number is milliseconds since the Unix epoch. `Temporal.Instant` and `Temporal.ZonedDateTime` are those of the [Temporal API](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Temporal), from the browser or from [`temporal-polyfill`](https://www.npmjs.com/package/temporal-polyfill). Navara does not include a polyfill. `TimeInput` needs no setting in your `tsconfig.json`; to use the browser's `Temporal` in your own code, add `esnext.temporal` to `lib`. The types of some polyfills, such as `@js-temporal/polyfill`, do not match: pass `instant.epochMilliseconds` instead. A `Temporal.PlainDateTime` has no timezone, so it is a type error: convert it with `toZonedDateTime()` first.

`toEpochMilliseconds(time)` converts a `TimeInput` to milliseconds since the Unix epoch, for example in a Descriptor of your own that takes a time.
