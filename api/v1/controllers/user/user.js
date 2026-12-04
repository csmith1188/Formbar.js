const { classStateStore } = require("@services/classroom-service");
const { SCOPES } = require("@modules/permissions");
const { userHasScope } = require("@modules/scope-resolver");
const { getUserDataFromDb } = require("@services/user-service");
const { isAuthenticated } = require("@middleware/authentication");
const { isSelfOrHasScopes } = require("@middleware/permission-check");
const NotFoundError = require("@errors/not-found-error");
const AppError = require("@errors/app-error");

const selfOrManager = isSelfOrHasScopes(SCOPES.GLOBAL.USERS.MANAGE, "You do not have permission to view this user.");

/**
 * Let registered users view any user's profile, while OAuth app tokens (which only act for the user
 * who authorized them) and guests (who are created without credentials) stay limited to their own
 * profile unless they hold the manager scope.
 * @param {import("express").Request} req - Express request.
 * @param {import("express").Response} res - Express response.
 * @param {import("express").NextFunction} next - Express next function.
 * @returns {void}
 */
function limitProfileAccess(req, res, next) {
    if (req.user?.oauth || req.user?.isGuest) {
        return selfOrManager(req, res, next);
    }

    next();
}

/**
 * Register user controller routes.
 * @param {import("express").Router} router - router.
 * @returns {void}
 */
module.exports = (router) => {
    /**
     * @swagger
     * /api/v1/user/{id}:
     *   get:
     *     summary: Get user information by ID
     *     tags:
     *       - Users
     *     description: |
     *       Returns information about a user including profile data (digipogs, API status,
     *       PIN status, pogMeter). Any signed-in user can view another user's profile. The
     *       user's email address is only included when the requester is the user themselves
     *       or a manager. API key and PIN existence are only surfaced for the user's own
     *       profile. Guest sessions and OAuth app tokens can only view their own profile
     *       unless the requester is a manager.
     *     security:
     *       - bearerAuth: []
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         description: The ID of the user to retrieve
     *         schema:
     *           type: string
     *           example: "1"
     *     responses:
     *       200:
     *         description: User information returned successfully
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/User'
     *       401:
     *         description: Not authenticated
     *       403:
     *         description: A guest or OAuth app token tried to view another user's profile
     *       404:
     *         description: User not found
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/NotFoundError'
     */
    router.get("/user/:id", isAuthenticated, limitProfileAccess, async (req, res) => {
        const userId = req.params.id;
        req.infoEvent("user.view.attempt", "Attempting to view user by id", { targetUserId: userId });

        const userData = await getUserDataFromDb(userId);
        if (!userData) {
            throw new NotFoundError("User not found.", { event: "user.get.failed", reason: "user_not_found" });
        }

        const { id, displayName, email, digipogs, pin, password, permissions, verified } = userData;
        if (!id || !displayName || !email || digipogs === undefined) {
            throw new AppError("Unable to retrieve user information. Please try again.", {
                event: "user.get.failed",
                reason: "missing_required_fields",
            });
        }

        const requesterEmail = req.user?.email;
        const requesterUser = requesterEmail ? classStateStore.getUser(requesterEmail) : null;
        const isManager = requesterUser ? userHasScope(requesterUser, SCOPES.GLOBAL.USERS.MANAGE) : false;
        const isOwnProfile = String(req.user?.id) === String(userId);
        const oauthEmailVisible = Boolean(req.user?.oauth && req.user.scopes?.app?.includes(SCOPES.APP.EMAIL.READ));
        const emailVisible = req.user?.oauth ? isOwnProfile && oauthEmailVisible : isOwnProfile || isManager;

        // Load in-memory state for live pogMeter
        const liveUser = classStateStore.getUser(email);

        req.infoEvent("user.view.success", "User data returned", { targetUserId: userId });
        res.status(200).json({
            success: true,
            data: {
                id: id,
                displayName: displayName,
                email: emailVisible ? email : undefined,
                hasPin: isOwnProfile ? Boolean(pin) : undefined,
                hasPassword: isOwnProfile ? Boolean(password) : undefined,
                permissions: permissions,
                verified: verified,
                digipogs: digipogs,
                pogMeter: liveUser ? liveUser.pogMeter : 0,
            },
        });
    });
};
