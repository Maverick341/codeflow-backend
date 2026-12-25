import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import axios from 'axios';

import { asyncHandler } from '../utils/async-handler.js';
import {
    sendMail,
    emailVerificationMailGenContent,
    resetPasswordMailGenContent,
} from '../libs/mail.js';
import { ApiError } from '../utils/api-error.js';
import { ErrorCodes } from '../utils/constants.js';
import { ApiResponse } from '../utils/api-response.js';
import { uploadOnCloudinary } from '../libs/cloudinary.js';
import { db } from '../libs/db.js';
import { Prisma } from '../generated/prisma/client.ts';
import { Role } from '../generated/prisma/enums.ts';
import {
    comparePassword,
    generateAccessToken,
    generateNonce,
    generateRefreshToken,
    generateState,
    generateTemporaryToken,
    sanitize,
    verifyGoogleToken,
} from '../utils/auth.utils.js';

const registerUser = asyncHandler(async (req, res) => {
    let { fullname, email, username, password } = req.body;

    fullname = typeof fullname === 'string' ? fullname.trim() : fullname;
    email = typeof email === 'string' ? email.trim().toLowerCase() : email;
    username = typeof username === 'string' ? username.trim() : username;

    const isEmpty = (v) =>
        v == null || (typeof v === 'string' && v.trim() === '');

    if ([fullname, email, username, password].some(isEmpty)) {
        throw new ApiError(400, 'All fields are required', {
            code: ErrorCodes.MISSING_FIELDS,
        });
    }

    const existingUser = await db.user.findFirst({
        where: {
            OR: [
                { email: { equals: email, mode: 'insensitive' } },
                { username: { equals: username, mode: 'insensitive' } },
            ],
        },
        select: { id: true },
    });

    if (existingUser) {
        throw new ApiError(409, 'User with email or username already exists', {
            code: ErrorCodes.USER_ALREADY_EXISTS,
        });
    }

    // const avatarLocalPath = req.file?.path;

    // console.log(avatarLocalPath);

    // if (!avatarLocalPath) {
    //     throw new ApiError(400, 'Avatar file is required', {
    //         code: ErrorCodes.AVATAR_NOT_PROVIDED,
    //     });
    // }

    // const avatar = await uploadOnCloudinary(avatarLocalPath);

    const [unHashedToken, hashedToken, tokenExpiry] = generateTemporaryToken();
    let user;
    try {
        user = await db.user.create({
            data: {
                fullname,
                email,
                username,
                password,
                emailVerificationToken: hashedToken,
                emailVerificationTokenExpiry: tokenExpiry,
                role: Role.USER,
            },
        });
    } catch (err) {
        if (
            err instanceof Prisma.PrismaClientKnownRequestError &&
            err.code === 'P2002'
        ) {
            throw new ApiError(
                409,
                'User with email or username already exists',
                { code: ErrorCodes.USER_ALREADY_EXISTS }
            );
        }
        throw err;
    }

    const verificationUrl = `${process.env.CLIENT_URL}/verify-email/${unHashedToken}`;

    await sendMail({
        email: user.email,
        subject: 'Verify your email',
        mailGenContent: emailVerificationMailGenContent(
            user.username,
            verificationUrl
        ),
    });

    const response = new ApiResponse(
        201,
        sanitize(user),
        'User registered successfully. Please verify your email now.'
    );

    return res.status(response.statusCode).json(response);
});

const verifyEmail = asyncHandler(async (req, res) => {
    const { token } = req.params;

    if (!token) {
        throw new ApiError(400, 'Token is missing', {
            code: ErrorCodes.TOKEN_MISSING,
        });
    }

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    const [updatedUser] = await db.user.updateManyAndReturn({
        where: {
            emailVerificationToken: hashedToken,
            emailVerificationTokenExpiry: { gt: new Date() },
        },
        data: {
            isEmailVerified: true,
            emailVerificationToken: null,
            emailVerificationTokenExpiry: null,
        },
    });
    if (!updatedUser) {
        throw new ApiError(400, 'Invalid or expired token', {
            code: ErrorCodes.TOKEN_INVALID,
        });
    }

    const response = new ApiResponse(
        200,
        sanitize(updatedUser),
        'User account is verified'
    );

    return res.status(response.statusCode).json(response);
});

const resendVerificationEmail = asyncHandler(async (req, res) => {
    const { email } = req.body;

    const user = await db.user.findUnique({
        where: {
            email,
        },
    });

    if (!user) {
        throw new ApiError(
            400,
            'Account not found. Please verify your email or sign in again',
            {
                code: ErrorCodes.USER_NOT_FOUND,
            }
        );
    }

    if (user.isEmailVerified) {
        return res.status(200).json(
            new ApiResponse(
                200,
                {
                    isEmailVerified: user.isEmailVerified,
                },
                'Your email is already verified. Please log in'
            )
        );
    }

    const [unHashedToken, hashedToken, tokenExpiry] = generateTemporaryToken();

    const { count } = await db.user.updateMany({
        where: { id: user.id, isEmailVerified: false },
        data: {
            emailVerificationToken: hashedToken,
            emailVerificationTokenExpiry: tokenExpiry,
        },
    });

    if (!count) {
        return res
            .status(200)
            .json(
                new ApiResponse(
                    200,
                    { isEmailVerified: true },
                    'Your email is already verified. Please log in'
                )
            );
    }

    const verificationUrl = `${process.env.CLIENT_URL}/verify-email/${unHashedToken}`;

    await sendMail({
        email: user.email,
        subject: 'Verify your email',
        mailGenContent: emailVerificationMailGenContent(
            user.username,
            verificationUrl
        ),
    });

    const response = new ApiResponse(
        200,
        sanitize(user),
        'Verification email sent successfully, check your registered email inbox'
    );

    return res.status(response.statusCode).json(response);
});

const loginUser = asyncHandler(async (req, res) => {
    const { email, password } = req.body;

    if (!email || !password) {
        throw new ApiError(400, 'All fields are required', {
            code: ErrorCodes.MISSING_FIELDS,
        });
    }

    const user = await db.user.findFirst({
        where: {
            email,
        },
    });

    if (!user) {
        throw new ApiError(400, 'Invalid email or password', {
            code: ErrorCodes.INVALID_CREDENTIALS,
        });
    }

    if (!user.isEmailVerified) {
        throw new ApiError(400, 'User not verified', {
            code: ErrorCodes.USER_NOT_VERIFIED,
        });
    }

    const isMatch = await comparePassword(password, user);

    if (!isMatch) {
        throw new ApiError(400, 'Invalid password', {
            code: ErrorCodes.PASSWORDS_DO_NOT_MATCH,
        });
    }

    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);

    await db.user.update({
        where: { id: user.id },
        data: {
            refreshToken,
        },
    });

    res.cookie('accessToken', accessToken, {
        httpOnly: true,
        secure: true,
        sameSite: 'None',
        maxAge: 3600000,
    });

    res.cookie('refreshToken', refreshToken, {
        httpOnly: true,
        secure: true,
        sameSite: 'None',
        maxAge: 86400000,
    });
    const response = new ApiResponse(201, sanitize(user), 'Login successful');

    return res.status(response.statusCode).json(response);
});

const getUser = asyncHandler(async (req, res) => {
    const targetUserId = req.params.userId || req.user.id;

    if (req.params.userId && req.user.role !== Role.ADMIN) {
        throw new ApiError(403, "Forbidden: You cannot view this user's data", {
            code: ErrorCodes.UNAUTHORIZED_ACCESS,
        });
    }

    const user = await db.user.findUnique({
        where: { id: targetUserId },
        select: {
            id: true,
            email: true,
            username: true,
            fullname: true,
            avatarUrl: true,
            isEmailVerified: true,
            role: true,
            createdAt: true,
        },
    });

    if (!user) {
        throw new ApiError(400, 'User not found', {
            code: ErrorCodes.USER_NOT_FOUND,
        });
    }

    const response = new ApiResponse(200, user, 'Current User Shown');

    return res.status(response.statusCode).json(response);
});

const logoutUser = asyncHandler(async (req, res) => {
    const token = req.cookies.refreshToken;
    if (!token) {
        throw new ApiError(401, 'Not logged in', {
            code: ErrorCodes.LOGOUT_FAILED,
        });
    }

    let decoded;
    try {
        decoded = jwt.verify(token, process.env.REFRESH_TOKEN_SECRET);
    } catch {
        throw new ApiError(401, 'Invalid refresh token', {
            code: ErrorCodes.REFRESH_TOKEN_INVALID,
        });
    }
    if (typeof decoded?.id !== 'string') {
        throw new ApiError(401, 'Invalid refresh token', {
            code: ErrorCodes.REFRESH_TOKEN_INVALID,
        });
    }
    await db.user.updateMany({
        where: { id: decoded.id, refreshToken: token },
        data: { refreshToken: null },
    });

    const cookieOptions = {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        expires: new Date(0),
        path: '/',
    };

    res.cookie('accessToken', '', cookieOptions);
    res.cookie('refreshToken', '', cookieOptions);

    const response = new ApiResponse(201, undefined, 'Logged out successfully');

    return res.status(response.statusCode).json(response);
});

const refreshAccessToken = asyncHandler(async (req, res) => {
    const refreshToken = req.cookies?.refreshToken;

    if (!refreshToken) {
        throw new ApiError(401, 'No refresh token', {
            code: ErrorCodes.REFRESH_TOKEN_MISSING,
        });
    }

    let decoded;
    try {
        decoded = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET);
    } catch (error) {
        throw new ApiError(403, 'Invalid or expired refresh token', {
            code: ErrorCodes.REFRESH_TOKEN_INVALID,
        });
    }

    if (typeof decoded?.id !== 'string') {
        throw new ApiError(403, 'Invalid refresh token', {
            code: ErrorCodes.REFRESH_TOKEN_INVALID,
        });
    }
    const user = await db.user.findUnique({
        where: {
            id: decoded.id,
        },
    });

    if (!user) {
        throw new ApiError(404, 'User not found', {
            code: ErrorCodes.USER_NOT_FOUND,
        });
    }

    const newAccessToken = generateAccessToken(user);
    const newRefreshToken = generateRefreshToken(user);
    const { count } = await db.user.updateMany({
        where: { id: user.id, refreshToken },
        data: { refreshToken: newRefreshToken },
    });
    if (!count) {
        throw new ApiError(401, 'Refresh token is expired or used', {
            code: ErrorCodes.REFRESH_TOKEN_EXPIRED,
        });
    }

    const options = {
        httpOnly: true,
        secure: true,
        sameSite: 'none',
    };

    res.cookie('accessToken', newAccessToken, options);
    res.cookie('refreshToken', newRefreshToken, options);

    const response = new ApiResponse(
        201,
        { newAccessToken, newRefreshToken },
        'Tokens refreshed'
    );

    return res.status(response.statusCode).json(response);
});

const resetPasswordRequest = asyncHandler(async (req, res) => {
    const { email } = req.body;

    const user = await db.user.findUnique({
        where: {
            email,
        },
    });

    if (!user) {
        throw new ApiError(401, 'Invalid Email. No user found', {
            code: ErrorCodes.USER_NOT_FOUND,
        });
    }

    const [unHashedToken, hashedToken, tokenExpiry] = generateTemporaryToken();

    await db.user.update({
        where: { id: user.id },
        data: {
            forgotPasswordToken: hashedToken,
            forgotPasswordTokenExpiry: tokenExpiry,
        },
    });

    const passwordResetUrl = `${process.env.BASE_URL}api/v1/auth/resetPassword/${unHashedToken}`;

    await sendMail({
        email: user.email,
        subject: 'Password Reset Link',
        mailGenContent: resetPasswordMailGenContent(
            user.username,
            passwordResetUrl
        ),
    });

    const response = new ApiResponse(
        200,
        null,
        'Reset password email sent. Please check your inbox.'
    );

    return res.status(response.statusCode).json(response);
});

const resetPassword = asyncHandler(async (req, res) => {
    const { token } = req.params;

    const { password, confPassword } = req.body;

    if (password !== confPassword) {
        console.log('No match');
        throw new ApiError(400, 'Passwords do not match', {
            code: ErrorCodes.PASSWORDS_DO_NOT_MATCH,
        });
    }

    if (!token) {
        console.log('Token missing');
        throw new ApiError(400, 'Token is missing', {
            code: ErrorCodes.TOKEN_MISSING,
        });
    }

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    const [updatedUser] = await db.user.updateManyAndReturn({
        where: {
            forgotPasswordToken: hashedToken,
            forgotPasswordTokenExpiry: { gt: new Date() },
        },
        data: {
            password,
            refreshToken: null,
            forgotPasswordToken: null,
            forgotPasswordTokenExpiry: null,
        },
    });
    if (!updatedUser) {
        throw new ApiError(400, 'Invalid or expired token', {
            code: ErrorCodes.TOKEN_INVALID,
        });
    }

    const response = new ApiResponse(
        201,
        sanitize(updatedUser),
        'Password changed successfully'
    );

    return res.status(response.statusCode).json(response);
});

const updateUserDetails = asyncHandler(async (req, res) => {
    const { username, fullname } = req.body;

    const targetUserId = req.params.userId || req.user.id;

    if (req.params.userId && req.user.role !== Role.ADMIN) {
        throw new ApiError(
            403,
            'Forbidden: Not authorized to update this user',
            {
                code: ErrorCodes.UNAUTHORIZED_ACCESS,
            }
        );
    }

    const updates = {};

    if (username) {
        const existingUser = await db.user.findFirst({
            where: {
                username,
                id: { not: targetUserId },
            },
        });
        if (existingUser) {
            throw new ApiError(
                400,
                'User with email or username already exists',
                {
                    code: ErrorCodes.USER_ALREADY_EXISTS,
                }
            );
        }
        updates.username = username;
    }

    if (fullname) {
        updates.fullname = fullname;
    }

    if (Object.keys(updates).length === 0) {
        throw new ApiError(400, 'At least one field must be provided', {
            code: ErrorCodes.MISSING_FIELDS,
        });
    }

    const updatedUser = await db.user.update({
        where: { id: targetUserId },
        data: updates,
        select: {
            id: true,
            fullname: true,
            username: true,
            email: true,
            avatarUrl: true,
            role: true,
            createdAt: true,
            updatedAt: true,
        },
    });

    const response = new ApiResponse(
        200,
        updatedUser,
        'Account details updated successfully'
    );

    return res.status(response.statusCode).json(response);
});

const updateUserAvatar = asyncHandler(async (req, res) => {
    const avatarLocalPath = req.file?.path;

    if (!avatarLocalPath) {
        throw new ApiError(400, 'Avatar file is missing', {
            code: ErrorCodes.AVATAR_FILE_PATH_NOT_FOUND,
        });
    }

    const avatar = await uploadOnCloudinary(avatarLocalPath);

    const user = await db.user.update({
        where: { id: req.user?.id },
        data: {
            avatarUrl: avatar.url,
        },
    });

    const response = new ApiResponse(
        200,
        sanitize(user),
        'Avatar image updated successfully'
    );

    return res.status(response.statusCode).json(response);
});

async function createOAuthUser(data) {
    try {
        return await db.user.create({ data });
    } catch (error) {
        if (
            !(error instanceof Prisma.PrismaClientKnownRequestError) ||
            error.code !== 'P2002'
        ) {
            throw error;
        }
        const constraint = error.meta?.driverAdapterError?.cause?.constraint;
        const target =
            constraint?.index ?? constraint?.fields ?? error.meta?.target;
        const field = Array.isArray(target) ? target[0] : target;

        if (field === 'User_email_key' || field === 'email') {
            throw new ApiError(
                409,
                'An account already exists for this email. Sign in using your existing method.',
                {
                    code: ErrorCodes.OAUTH_ACCOUNT_EXISTS,
                }
            );
        }
        if (field === 'User_username_key' || field === 'username') {
            throw new ApiError(409, 'Username already taken', {
                code: ErrorCodes.USER_ALREADY_EXISTS,
            });
        }
        throw new ApiError(409, 'Account or username already exists', {
            code: ErrorCodes.USER_ALREADY_EXISTS,
        });
    }
}

const googleCookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
};

function setGoogleSessionCookies(res, { accessToken, refreshToken }) {
    res.cookie('accessToken', accessToken, {
        ...googleCookieOptions,
        maxAge: 3600000,
    });
    res.cookie('refreshToken', refreshToken, {
        ...googleCookieOptions,
        maxAge: 86400000,
    });
}

const googleLogin = asyncHandler(async (req, res) => {
    const token = req.cookies.accessToken;
    if (token) {
        throw new ApiError(
            409,
            "You're already logged in. Logout before logging in again",
            {
                code: ErrorCodes.ALREADY_LOGGED_IN,
            }
        );
    }

    const state = generateState();
    const nonce = generateNonce();

    // Store state and nonce in session cookies
    res.cookie('oauth_state', state, {
        ...googleCookieOptions,
        maxAge: 600000,
    });
    res.cookie('oauth_nonce', nonce, {
        ...googleCookieOptions,
        maxAge: 600000,
    });

    const params = new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID,
        redirect_uri: process.env.GOOGLE_REDIRECT_URI,
        response_type: 'code',
        scope: 'email profile openid',
        access_type: 'offline',
        prompt: 'consent',
        state,
        nonce,
    });
    return res.redirect(
        `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`
    );
});

const googleCallback = asyncHandler(async (req, res) => {
    const { code, state, error } = req.query;
    const savedState = req.cookies.oauth_state;
    const savedNonce = req.cookies.oauth_nonce;

    res.clearCookie('oauth_state', googleCookieOptions);
    res.clearCookie('oauth_nonce', googleCookieOptions);

    if (!state || !savedState || state !== savedState) {
        throw new ApiError(401, 'Invalid state parameter', {
            code: ErrorCodes.INVALID_OAUTH_STATE,
        });
    }

    if (error || typeof code !== 'string' || !code.trim()) {
        throw new ApiError(
            400,
            error
                ? 'Google sign-in was denied'
                : 'Missing Google authorization code',
            { code: ErrorCodes.INVALID_AUTH_CODE }
        );
    }

    // Exchange code for Google tokens
    const tokenResponse = await axios.post(
        'https://oauth2.googleapis.com/token',
        null,
        {
            params: {
                client_id: process.env.GOOGLE_CLIENT_ID,
                client_secret: process.env.GOOGLE_CLIENT_SECRET,
                redirect_uri: process.env.GOOGLE_REDIRECT_URI,
                code,
                grant_type: 'authorization_code',
            },
        }
    );

    const { id_token } = tokenResponse.data;
    if (!id_token) {
        throw new ApiError(400, 'Missing ID token from Google', {
            code: ErrorCodes.MISSING_ID_TOKEN,
        });
    }

    const decodedToken = await verifyGoogleToken(id_token);
    if (!decodedToken) {
        throw new ApiError(401, 'Invalid ID token', {
            code: ErrorCodes.INVALID_ID_TOKEN,
        });
    }

    if (!decodedToken.nonce || decodedToken.nonce !== savedNonce) {
        throw new ApiError(401, 'Invalid nonce parameter', {
            code: ErrorCodes.INVALID_NONCE,
        });
    }

    const { sub: googleId, email: googleEmail, email_verified } = decodedToken;
    if (typeof googleId !== 'string' || !googleId.trim()) {
        throw new ApiError(401, 'Invalid ID token', {
            code: ErrorCodes.INVALID_ID_TOKEN,
        });
    }

    const user = await db.user.findUnique({ where: { googleId } });
    if (!user) {
        const email =
            typeof googleEmail === 'string'
                ? googleEmail.trim().toLowerCase()
                : '';
        if (email_verified !== true || !email) {
            throw new ApiError(
                400,
                'Verify an email address on Google before signing up',
                { code: ErrorCodes.OAUTH_VERIFIED_EMAIL_REQUIRED }
            );
        }

        if (await db.user.findUnique({ where: { email } })) {
            throw new ApiError(
                409,
                'An account already exists for this email. Sign in using your existing method.',
                { code: ErrorCodes.OAUTH_ACCOUNT_EXISTS }
            );
        }

        const tempToken = jwt.sign(
            {
                googleId,
                email,
                emailVerified: true,
                name: decodedToken.name,
                url: decodedToken.picture?.replace(/=s\d+-c$/, '=s256-c'),
            },
            process.env.TEMP_TOKEN_SECRET,
            { expiresIn: '5m' }
        );

        res.cookie('tempToken', tempToken, {
            ...googleCookieOptions,
            maxAge: 5 * 60 * 1000,
        });

        return res.redirect(`${process.env.CLIENT_URL}/complete-profile`);
    }

    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);
    await db.user.update({
        where: { id: user.id },
        data: { refreshToken },
    });

    setGoogleSessionCookies(res, { accessToken, refreshToken });
    return res.redirect(new URL('/', process.env.CLIENT_URL).href);
});

const completeGoogleSignup = asyncHandler(async (req, res) => {
    const username =
        typeof req.body.username === 'string'
            ? req.body.username.trim().toLowerCase()
            : '';
    const { email, emailVerified, googleId, name, url } = req.tempUser;

    if (emailVerified !== true) {
        throw new ApiError(401, 'Restart Google sign-in to verify your email', {
            code: ErrorCodes.OAUTH_VERIFIED_EMAIL_REQUIRED,
        });
    }

    if (!username) {
        throw new ApiError(400, 'Username is required', {
            code: ErrorCodes.MISSING_FIELDS,
        });
    }

    if (
        await db.user.findUnique({ where: { username }, select: { id: true } })
    ) {
        throw new ApiError(409, 'Username already taken', {
            code: ErrorCodes.USER_ALREADY_EXISTS,
        });
    }

    const account = {
        id: crypto.randomUUID(),
        role: Role.USER,
        email: email.trim().toLowerCase(),
        username,
    };
    const accessToken = generateAccessToken(account);
    const refreshToken = generateRefreshToken(account);
    const user = await createOAuthUser({
        ...account,
        googleId,
        isEmailVerified: true,
        fullname: name,
        avatarUrl: url,
        refreshToken,
    });

    res.clearCookie('tempToken', googleCookieOptions);
    setGoogleSessionCookies(res, { accessToken, refreshToken });

    return res
        .status(201)
        .json(new ApiResponse(201, sanitize(user), 'Google Signup completed'));
});

const githubLogin = asyncHandler(async (req, res) => {
    const token = req.cookies.accessToken;
    if (token) {
        throw new ApiError(
            401,
            'Already logged in. Logout before logging in again',
            {
                code: ErrorCodes.OAUTH_LOGIN_FAILED,
            }
        );
    }

    const state = generateState();
    res.cookie('oauth_state', state, {
        httpOnly: true,
        maxAge: 600000,
        sameSite: 'lax',
    });

    const githubAuthUrl = `https://github.com/login/oauth/authorize?client_id=${process.env.GITHUB_CLIENT_ID}&redirect_uri=${process.env.GITHUB_REDIRECT_URI}&scope=user:email&state=${state}`;

    res.redirect(githubAuthUrl);
});

const githubCallback = asyncHandler(async (req, res) => {
    const { code, state } = req.query;
    const savedState = req.cookies.oauth_state;
    res.clearCookie('oauth_state');

    if (!state || !savedState || state !== savedState) {
        throw new ApiError(401, 'Invalid state parameter', {
            code: ErrorCodes.INVALID_OAUTH_STATE,
        });
    }

    // Exchange code for access token
    const tokenResponse = await axios.post(
        'https://github.com/login/oauth/access_token',
        {
            client_id: process.env.GITHUB_CLIENT_ID,
            client_secret: process.env.GITHUB_CLIENT_SECRET,
            code,
            redirect_uri: process.env.GITHUB_REDIRECT_URI,
        },
        {
            headers: {
                Accept: 'application/json',
            },
        }
    );

    const githubAccessToken = tokenResponse.data.access_token;
    if (!githubAccessToken) {
        throw new ApiError(401, 'No access token received from GitHub', {
            code: ErrorCodes.OAUTH_NO_ACCESS_TOKEN,
        });
    }

    // Get user info from GitHub
    const userInfo = await axios.get('https://api.github.com/user', {
        headers: {
            Authorization: `Bearer ${githubAccessToken}`,
        },
    });

    const { id, login, name, avatar_url } = userInfo.data ?? {};
    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new ApiError(401, 'Invalid GitHub user ID', {
            code: ErrorCodes.OAUTH_LOGIN_FAILED,
        });
    }
    const githubId = String(id);
    const existingUser = await db.user.findUnique({ where: { githubId } });
    let account = existingUser;

    if (!account) {
        const emails = await axios.get('https://api.github.com/user/emails', {
            headers: {
                Authorization: `Bearer ${githubAccessToken}`,
            },
        });
        const verifiedEmails = emails.data.filter(
            ({ email, verified }) =>
                verified === true && typeof email === 'string' && email.trim()
        );
        const verifiedEmail =
            verifiedEmails.find(({ primary }) => primary) ?? verifiedEmails[0];

        if (!verifiedEmail) {
            throw new ApiError(
                400,
                'Verify an email address on GitHub before signing up',
                { code: ErrorCodes.OAUTH_VERIFIED_EMAIL_REQUIRED }
            );
        }

        const email = verifiedEmail.email.trim().toLowerCase();
        if (await db.user.findUnique({ where: { email } })) {
            throw new ApiError(
                409,
                'An account already exists for this email. Sign in using your existing method.',
                { code: ErrorCodes.OAUTH_ACCOUNT_EXISTS }
            );
        }

        let username = login.trim().toLowerCase();
        if (await db.user.findUnique({ where: { username } })) {
            username = `${username}-${crypto.randomUUID().slice(0, 5)}`;
        }

        account = { id: crypto.randomUUID(), role: Role.USER, email, username };
    }

    const accessToken = generateAccessToken(account);
    const refreshToken = generateRefreshToken(account);
    const user = existingUser
        ? await db.user.update({
              where: { id: account.id },
              data: { refreshToken },
          })
        : await createOAuthUser({
              ...account,
              githubId,
              isEmailVerified: true,
              fullname: name || login,
              avatarUrl:
                  avatar_url || `https://github.com/identicons/${login}.png`,
              refreshToken,
          });

    res.cookie('accessToken', accessToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        maxAge: 3600000,
    });

    res.cookie('refreshToken', refreshToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        maxAge: 3600000,
    });

    return res
        .status(201)
        .json(new ApiResponse(201, sanitize(user), 'GitHub Login successful'));
});

export {
    registerUser,
    verifyEmail,
    resendVerificationEmail,
    loginUser,
    getUser,
    logoutUser,
    refreshAccessToken,
    resetPasswordRequest,
    resetPassword,
    updateUserDetails,
    updateUserAvatar,
    googleLogin,
    googleCallback,
    completeGoogleSignup,
    githubLogin,
    githubCallback,
};
