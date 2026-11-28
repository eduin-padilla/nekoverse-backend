import { Router } from "express";
import { registerController, loginController, getProfileController, updateProfileController, changePasswordController, logoutController, logoutLocallyController } from "../controllers/authController.js";
import { authMiddleware } from "../../../middlewares/authMiddleware.js";
import { changePasswordIpLimit, changePasswordUserLimit, loginIdentityLimit, loginIpLimit, registerIpLimit } from "../middlewares/authRateLimits.js";
import { validateLogin } from "../middlewares/validateLogin.js";

const authRouter = Router();

authRouter.post("/register", registerIpLimit, registerController);
authRouter.post("/login", loginIpLimit, validateLogin, loginIdentityLimit, loginController);
authRouter.post("/logout", authMiddleware, logoutController);
authRouter.post("/logout/local", logoutLocallyController);
authRouter.get("/me", authMiddleware, getProfileController);
authRouter.patch("/me", authMiddleware, updateProfileController);
authRouter.patch("/change-password", changePasswordIpLimit, authMiddleware, changePasswordUserLimit, changePasswordController);
 


export default authRouter;
