#!/bin/bash
#SBATCH --job-name=vlm_firstpass
#SBATCH --account=<your_account>
#SBATCH --partition=gpu-l40s
#SBATCH --nodes=1
#SBATCH --ntasks-per-node=4
#SBATCH --mem=12G
#SBATCH --time=48:00:00
#SBATCH --requeue
#SBATCH --chdir=/path/to/artscape/pipeline
#SBATCH --output=/path/to/artscape/pipeline/cluster/outputs/vlm_firstpass_%j.out
#SBATCH --error=/path/to/artscape/pipeline/cluster/outputs/vlm_firstpass_%j.err

# Build the container once, from cluster/:  apptainer build urbanart.sif urbanart.def
# Create the log directory before submitting:  mkdir -p cluster/outputs
module load apptainer

TIMESTAMP=$(date +%m%d_%H%M)

apptainer exec --bind /path/to:/path/to /path/to/artscape/pipeline/cluster/urbanart.sif bash /path/to/artscape/pipeline/cluster/first_pass.sh &> /path/to/artscape/pipeline/cluster/outputs/vlm_firstpass_${TIMESTAMP}_${SLURM_JOB_ID}.txt