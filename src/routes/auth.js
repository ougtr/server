const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { getUserByLogin, getUserById } = require('../services/userService');
const { JWT_SECRET } = require('../config');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

const createSession = (user) => {
  const payload = { id: user.id, login: user.login, role: user.role };
  const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '12h' });
  return { token, user: payload };
};

router.post('/login', async (req, res) => {
  const { login, password } = req.body;
  if (!login || !password) {
    return res.status(400).json({ message: 'Login et mot de passe requis' });
  }

  try {
    const user = await getUserByLogin(login.trim());
    if (!user) {
      return res.status(401).json({ message: 'Identifiants invalides' });
    }

    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) {
      return res.status(401).json({ message: 'Identifiants invalides' });
    }

    res.json(createSession(user));
  } catch (error) {
    res.status(500).json({ message: 'Erreur lors de la connexion' });
  }
});

router.post('/refresh', authenticate, async (req, res) => {
  try {
    const user = await getUserById(req.user.id);
    if (!user) return res.status(401).json({ message: 'Utilisateur introuvable' });
    res.json(createSession(user));
  } catch (error) {
    res.status(500).json({ message: 'Renouvellement de session impossible' });
  }
});

module.exports = router;
