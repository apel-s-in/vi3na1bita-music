'use strict';
// Logical preparation deadline. Never physically delete wallet/escrow evidence.
const PREPARATION_MS = 5 * 60 * 1000;
const deadline = value => Number(value?.preparationDeadlineAt) || (Number(value?.createdAt) > 0 ? Number(value.createdAt) + PREPARATION_MS : 0);
const started = match => !!(match?.rps?.firstPlayerId || Number(match?.battleStartedAt) > 0 || Object.keys(match?.submissions || {}).length);
const preparationExpired = (match, at) => !started(match) && deadline(match) > 0 && at >= deadline(match);
module.exports = { PREPARATION_MS, deadline, started, preparationExpired };
