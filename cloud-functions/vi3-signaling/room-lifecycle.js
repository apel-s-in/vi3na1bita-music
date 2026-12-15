'use strict';
const PREPARATION_MS = 5 * 60 * 1000;
const deadline = value => Number(value?.idleDeadlineAt) || Number(value?.preparationDeadlineAt) || (Number(value?.createdAt) > 0 ? Number(value.createdAt) + PREPARATION_MS : 0);
const started = match => !!(match?.rps?.firstPlayerId || Number(match?.battleStartedAt) > 0 || Object.keys(match?.submissions || {}).length);
const idleExpired = (value, at) => deadline(value) > 0 && at >= deadline(value);
const preparationExpired = (match, at) => !started(match) && idleExpired(match, at);
module.exports = { PREPARATION_MS, deadline, started, idleExpired, preparationExpired };

