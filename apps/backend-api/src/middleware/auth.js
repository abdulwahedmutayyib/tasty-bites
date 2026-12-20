'use strict';

const jwt = require('jsonwebtoken');

function authenticateToken(config) {
  return (req, res, next) => {
    const header = req.get('authorization');
    const match = typeof header === 'string' && header.match(/^Bearer ([^\s]+)$/i);
    if (!match) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required.' } });
    try {
      req.auth = jwt.verify(match[1], config.JWT_SECRET, {
        algorithms: ['HS256'], issuer: config.JWT_ISSUER, audience: config.JWT_AUDIENCE,
        clockTolerance: 5, maxAge: '12h'
      });
      if (typeof req.auth.sub !== 'string' || !req.auth.sub) throw new Error('Invalid subject');
      return next();
    } catch {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token.' } });
    }
  };
}

function requireAdmin(req, res, next) {
  if (!['ADMIN', 'BRANCH_ADMIN'].includes(req.auth?.role)) {
    return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required.' } });
  }
  return next();
}

function requireMasterAdmin(req, res, next) {
  if (req.auth?.role !== 'ADMIN') return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Master administrator access required.' } });
  return next();
}

module.exports = { authenticateToken, requireAdmin, requireMasterAdmin };
