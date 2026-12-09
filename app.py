import os
from flask import Flask, jsonify, request, send_from_directory
from werkzeug.middleware.proxy_fix import ProxyFix
from datetime import datetime
import json
from pathlib import Path
from database import init_db, get_connection, find_matching_user

BASE_DIR = Path(__file__).parent
STATIC_DIR = BASE_DIR / "static"

app = Flask(__name__, static_folder=str(STATIC_DIR), static_url_path="/static")
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1, x_prefix=1)
init_db()


@app.route("/")
def index():
    """Serve the main web application."""
    return send_from_directory(STATIC_DIR, "index.html")


@app.route("/health", methods=["GET"])
def health_check():
    """Health check endpoint for cloud load balancers and hosting platforms."""
    return jsonify({"status": "ok"}), 200


@app.route("/api/stats", methods=["GET"])
def get_stats():
    """Return dashboard summary statistics."""
    conn = get_connection()
    total_users = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
    active_policies = conn.execute(
        "SELECT COUNT(*) FROM access_policies WHERE is_active = 1"
    ).fetchone()[0]
    total_logs = conn.execute("SELECT COUNT(*) FROM access_logs").fetchone()[0]
    granted_logs = conn.execute(
        "SELECT COUNT(*) FROM access_logs WHERE decision = 'GRANTED'"
    ).fetchone()[0]
    denied_logs = conn.execute(
        "SELECT COUNT(*) FROM access_logs WHERE decision = 'DENIED'"
    ).fetchone()[0]
    conn.close()

    return jsonify({
        "total_users": total_users,
        "active_policies": active_policies,
        "total_scans": total_logs,
        "granted_count": granted_logs,
        "denied_count": denied_logs,
    })


@app.route("/api/users", methods=["GET"])
def list_users():
    """List all enrolled biometric users."""
    conn = get_connection()
    rows = conn.execute(
        """
        SELECT id, full_name, role, department, registered_gender, registered_age, created_at
        FROM users ORDER BY id DESC
        """
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route("/api/users", methods=["POST"])
def create_user():
    """Enroll a new user with their biometric face descriptor."""
    data = request.get_json(silent=True) or {}
    full_name = (data.get("full_name") or "").strip()
    role = (data.get("role") or "Staff").strip()
    department = (data.get("department") or "General").strip()
    registered_gender = (data.get("registered_gender") or "").strip()
    registered_age = data.get("registered_age")
    face_descriptor = data.get("face_descriptor")

    if not full_name or not registered_gender or registered_age is None:
        return jsonify({"error": "full_name, registered_gender, and registered_age are required."}), 400

    if not isinstance(face_descriptor, list) or len(face_descriptor) == 0:
        return jsonify({"error": "Valid face_descriptor array is required."}), 400

    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    conn = get_connection()
    cur = conn.cursor()
    cur.execute(
        """
        INSERT INTO users (full_name, role, department, registered_gender, registered_age, face_descriptor, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (full_name, role, department, registered_gender, int(registered_age), json.dumps(face_descriptor), now),
    )
    user_id = cur.lastrowid
    conn.commit()
    conn.close()

    return jsonify({"id": user_id, "full_name": full_name, "created_at": now}), 201


@app.route("/api/users/<int:user_id>", methods=["DELETE"])
def delete_user(user_id):
    """Remove an enrolled user."""
    conn = get_connection()
    cur = conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
    conn.commit()
    conn.close()
    if cur.rowcount == 0:
        return jsonify({"error": "User not found."}), 404
    return jsonify({"deleted": user_id})


@app.route("/api/policies", methods=["GET"])
def list_policies():
    """List all zone access policies."""
    conn = get_connection()
    rows = conn.execute("SELECT * FROM access_policies ORDER BY id ASC").fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route("/api/policies", methods=["POST"])
def create_policy():
    """Create a new zone access policy."""
    data = request.get_json(silent=True) or {}
    zone_name = (data.get("zone_name") or "").strip()
    description = (data.get("description") or "").strip()
    min_age = int(data.get("min_age", 0))
    max_age = int(data.get("max_age", 120))
    allowed_gender = (data.get("allowed_gender") or "Any").strip()
    require_registered = 1 if data.get("require_registered_match") else 0

    if not zone_name:
        return jsonify({"error": "zone_name is required."}), 400
    if min_age > max_age:
        return jsonify({"error": "min_age cannot exceed max_age."}), 400

    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute(
            """
            INSERT INTO access_policies
            (zone_name, description, min_age, max_age, allowed_gender, require_registered_match, is_active)
            VALUES (?, ?, ?, ?, ?, ?, 1)
            """,
            (zone_name, description, min_age, max_age, allowed_gender, require_registered),
        )
        policy_id = cur.lastrowid
        conn.commit()
    except Exception as exc:
        conn.close()
        return jsonify({"error": f"Could not create policy: {exc}"}), 400

    conn.close()
    return jsonify({"id": policy_id, "zone_name": zone_name}), 201


@app.route("/api/policies/<int:policy_id>/toggle", methods=["PATCH"])
def toggle_policy(policy_id):
    """Toggle a policy's active status."""
    conn = get_connection()
    row = conn.execute("SELECT is_active FROM access_policies WHERE id = ?", (policy_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"error": "Policy not found."}), 404
    new_state = 0 if row["is_active"] else 1
    conn.execute("UPDATE access_policies SET is_active = ? WHERE id = ?", (new_state, policy_id))
    conn.commit()
    conn.close()
    return jsonify({"id": policy_id, "is_active": new_state})


@app.route("/api/policies/<int:policy_id>", methods=["DELETE"])
def delete_policy(policy_id):
    """Delete an access policy."""
    conn = get_connection()
    cur = conn.execute("DELETE FROM access_policies WHERE id = ?", (policy_id,))
    conn.commit()
    conn.close()
    if cur.rowcount == 0:
        return jsonify({"error": "Policy not found."}), 404
    return jsonify({"deleted": policy_id})


@app.route("/api/verify", methods=["POST"])
def verify_access():
    """Evaluate biometric age/gender/identity against the selected zone policy."""
    data = request.get_json(silent=True) or {}
    policy_id = data.get("policy_id")
    detected_age = data.get("detected_age")
    detected_gender = (data.get("detected_gender") or "").strip()
    detected_emotion = (data.get("detected_emotion") or "Neutral").strip()
    confidence = float(data.get("confidence", 0.0))
    face_descriptor = data.get("face_descriptor") or []

    if policy_id is None or detected_age is None or not detected_gender:
        return jsonify({"error": "policy_id, detected_age, and detected_gender are required."}), 400

    detected_age = int(round(float(detected_age)))

    conn = get_connection()
    policy = conn.execute("SELECT * FROM access_policies WHERE id = ?", (policy_id,)).fetchone()
    if not policy:
        conn.close()
        return jsonify({"error": "Access policy not found."}), 404

    matched_user, match_distance = find_matching_user(face_descriptor)
    user_id = matched_user["id"] if matched_user else None
    user_name = matched_user["full_name"] if matched_user else (data.get("username") or "Unregistered Visitor")

    reasons = []
    if not policy["is_active"]:
        reasons.append("Zone policy is currently disabled")
    if detected_age < policy["min_age"] or detected_age > policy["max_age"]:
        reasons.append(f"Detected age ({detected_age}) outside allowed range ({policy['min_age']}–{policy['max_age']})")
    if policy["allowed_gender"] != "Any" and detected_gender.lower() != policy["allowed_gender"].lower():
        reasons.append(f"Detected gender ({detected_gender}) does not match required ({policy['allowed_gender']})")
    if policy["require_registered_match"] and not matched_user:
        reasons.append("Registered biometric identity match required")

    decision = "DENIED" if reasons else "GRANTED"
    reason_text = "; ".join(reasons) if reasons else "All biometric & policy checks passed"

    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    conn.execute(
        """
        INSERT INTO access_logs
        (timestamp, user_id, user_name, zone_name, detected_age, detected_gender, detected_emotion, confidence, decision, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (now, user_id, user_name, policy["zone_name"], detected_age, detected_gender, detected_emotion, round(confidence, 3), decision, reason_text),
    )
    conn.commit()
    conn.close()

    return jsonify({
        "decision": decision,
        "reason": reason_text,
        "zone_name": policy["zone_name"],
        "detected_age": detected_age,
        "detected_gender": detected_gender,
        "detected_emotion": detected_emotion,
        "confidence": round(confidence, 3),
        "matched_user": {
            "id": user_id,
            "full_name": user_name,
            "role": matched_user["role"] if matched_user else "Visitor",
            "distance": match_distance,
        },
        "timestamp": now,
    })


@app.route("/api/logs", methods=["GET"])
def list_logs():
    """Return recent access control audit logs."""
    decision_filter = request.args.get("decision", "").strip().upper()
    conn = get_connection()
    if decision_filter in ("GRANTED", "DENIED"):
        rows = conn.execute(
            "SELECT * FROM access_logs WHERE decision = ? ORDER BY id DESC LIMIT 100",
            (decision_filter,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT * FROM access_logs ORDER BY id DESC LIMIT 100"
        ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route("/api/logs", methods=["DELETE"])
def clear_logs():
    """Clear all access logs."""
    conn = get_connection()
    conn.execute("DELETE FROM access_logs")
    conn.commit()
    conn.close()
    return jsonify({"cleared": True})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    host = os.environ.get("HOST", "0.0.0.0" if "PORT" in os.environ else "127.0.0.1")
    print(f"Starting Biometric Access Control System at http://{host}:{port}")
    app.run(host=host, port=port, debug=False)
