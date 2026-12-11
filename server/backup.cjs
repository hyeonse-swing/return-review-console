'use strict';

const { BackupError, backupDatabase, restoreDatabase } = require('./backup.mjs');

exports.BackupError = BackupError;
exports.backupDatabase = backupDatabase;
exports.restoreDatabase = restoreDatabase;
