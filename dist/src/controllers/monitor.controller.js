import { MonitorService } from "../services/monitor.service";
export const createMonitor = async (req, res) => {
    try {
        const userId = req.user.id;
        const monitor = await MonitorService.create({ ...req.body, userId });
        res.status(201).json({
            status: "success",
            data: monitor,
        });
    }
    catch (error) {
        console.error("createMonitor error:", error);
        res.status(400).json({
            status: "fail",
            message: "Invalid data or database error",
        });
    }
};
export const getAllMonitors = async (req, res) => {
    const userId = req.user.id;
    const monitors = await MonitorService.getAllByUserId(userId);
    res.json(monitors);
};
