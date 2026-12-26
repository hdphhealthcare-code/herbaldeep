const router = require('express').Router();
const c = require('../controllers/authController');
const { protect, authorize } = require('../middleware/auth');

router.post('/login', c.login);
router.get('/me', protect, c.me);
router.put('/change-password', protect, authorize('admin'), c.changePassword);

module.exports = router;
